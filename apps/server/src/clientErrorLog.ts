import { readAdminObject } from "./adminRead"

/**
 * A readable record of what broke in a user's browser.
 *
 * The client already posts its errors to `/api/client-errors`. Until now the
 * handler ran `console.error` and stopped, which means the report survived only
 * as long as someone happened to be running `wrangler tail`. During a private
 * alpha that is the same as having no report at all: the first anyone learns of
 * a broken flow is the user mentioning it, if they bother.
 *
 * So the last reports are kept in one Durable Object — a ring buffer, newest
 * first — and read back through `GET /api/admin/errors`, behind the same admin
 * validation as every other admin route. Deliberately not a log service: no new
 * vendor, no new secret, no egress, and it is bounded, so it cannot grow into a
 * cost of its own.
 *
 * The Worker keeps a sanitized report, receipt time, page and user agent.
 * No session lookup: identifying the reporter would
 * mean an identity round-trip on a route that must stay cheap enough to absorb
 * an error storm, and the report itself is what needs reading.
 */

/** Reports kept. At the route's own ceiling of 120/minute this is a couple of minutes of a storm. */
export const CLIENT_ERROR_LOG_LIMIT = 200

/**
 * The whole log lives under one Durable Object storage key, and a stored value
 * may not exceed 128 KiB. The route accepts a report of up to 16 KiB, so a
 * count alone is not a bound: two hundred large ones would be megabytes, the
 * `put` would throw, and — because appending must never fail the report — the
 * throw would be swallowed and the log would silently stop recording. Which is
 * the exact failure this module exists to end.
 *
 * So the real constraint is bytes. The budget is set well under the limit to
 * leave room for the key and the store's own framing.
 */
export const CLIENT_ERROR_LOG_MAX_BYTES = 96 * 1024

/**
 * The most one report may occupy. A stack trace is worth keeping and a 16 KiB
 * blob is not worth evicting fifty other reports for, so an oversized one is
 * truncated rather than dropped: what broke is usually in the first lines.
 */
export const CLIENT_ERROR_RECORD_MAX_BYTES = 4 * 1024

export interface ClientErrorStorage {
  readonly get: <T>(key: string) => Promise<T | undefined>
  readonly put: (key: string, value: unknown) => Promise<void>
}

export interface ClientErrorStub {
  readonly fetch: (request: Request) => Promise<Response>
}

export interface ClientErrorNamespace {
  readonly idFromName: (name: string) => unknown
  readonly get: (id: unknown) => ClientErrorStub
}

export interface ClientErrorRecord {
  /** When the Worker received it, ISO 8601. */
  readonly at: string
  /** The page that reported, when the request carried a referer. */
  readonly page?: string
  readonly userAgent?: string
  /** Selected diagnostic fields or a plain text message. */
  readonly report: unknown
}

// Stack frames can contain signed URLs. Drop credential-bearing lines in
// full so quoted values and whitespace cannot leave fragments behind.
const scrubText = (text: string): string =>
  text.split(/\r?\n/).map((line) => {
    if (/\b(?:bearer|basic)\s+|(?:authorization|cookie|password|secret|token|api[_-]?key)["']?\s*[:=]|https?:\/\/[^\s/]+@/i.test(line)) {
      return "[redacted]"
    }
    return line.replace(/[?#]\S*/g, "[redacted]")
  }).join("\n")

const pageUrl = (raw: string | null): string | undefined => {
  if (!raw) return undefined
  try {
    const url = raw.startsWith("/") ? new URL(raw, "https://report.invalid") : new URL(raw)
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
    return raw.startsWith("/") ? url.pathname : url.origin + url.pathname
  } catch {
    return undefined
  }
}

const sanitizedReport = (text: string): unknown => {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return scrubText(text)
  }
  if (typeof body === "string") return scrubText(body)
  if (!body || typeof body !== "object") return "[unsupported report]"
  const record: Record<string, string> = {}
  for (const [key, value] of Object.entries(body)) {
    if (typeof value !== "string") continue
    if (key === "url") record.url = pageUrl(value) ?? ""
    if (["message", "stack", "kind", "at"].includes(key)) record[key] = scrubText(value)
  }
  return record
}

export const sanitizeClientError = (text: string, headers: Headers, now: number): ClientErrorRecord => {
  const page = pageUrl(headers.get("referer"))
  const userAgent = headers.get("user-agent")
  return {
    at: new Date(now).toISOString(),
    ...(page ? { page } : {}),
    ...(userAgent ? { userAgent: scrubText(userAgent) } : {}),
    report: sanitizedReport(text)
  }
}

const LOG_KEY = "reports"

/*
 * Real UTF-8 bytes, not JSON characters. The store measures bytes and
 * JSON.stringify leaves non-ASCII literal, so a message in a language that
 * is not English costs up to three bytes a character — counting characters
 * would under-measure exactly the reports written by the users hardest to
 * support.
 */
const encoder = new TextEncoder()
const sizeOf = (value: unknown): number => encoder.encode(JSON.stringify(value) ?? "").length

/** Leave at least half an oversized record for the report and its framing. */
const capMetadata = (value: string): string => {
  const limit = CLIENT_ERROR_RECORD_MAX_BYTES / 4
  if (sizeOf(value) <= limit) return value
  let head = value.slice(0, limit)
  while (sizeOf(head + "…") > limit) head = head.slice(0, Math.floor(head.length * 0.75))
  // Avoid splitting a supplementary character at the cut.
  return head.replace(/[\uD800-\uDBFF]$/, "") + "…"
}

/** One report, cut to its byte budget. The truncation is stated, never silent. */
export const capRecord = (record: ClientErrorRecord): ClientErrorRecord => {
  if (sizeOf(record) <= CLIENT_ERROR_RECORD_MAX_BYTES) return record
  const trimmed: ClientErrorRecord = {
    ...record,
    ...(record.page === undefined ? {} : { page: capMetadata(record.page) }),
    ...(record.userAgent === undefined ? {} : { userAgent: capMetadata(record.userAgent) })
  }
  if (sizeOf(trimmed) <= CLIENT_ERROR_RECORD_MAX_BYTES) return trimmed
  const text = typeof record.report === "string" ? record.report : (JSON.stringify(record.report) ?? "")
  const withHead = (head: string): ClientErrorRecord => ({
    ...trimmed,
    report: `${head}… [truncated from ${text.length} characters]`
  })
  /*
   * String.slice counts characters and the budget counts bytes, so a first
   * guess in characters overshoots by up to 3x on non-ASCII text. Shrink
   * geometrically until it actually fits — a handful of iterations, and
   * correct for any alphabet rather than for English only.
   */
  let head = text.slice(0, CLIENT_ERROR_RECORD_MAX_BYTES)
  while (head.length > 0 && sizeOf(withHead(head)) > CLIENT_ERROR_RECORD_MAX_BYTES) {
    head = head.slice(0, Math.floor(head.length * 0.75))
  }
  // As with metadata, a UTF-16 cut can leave half a supplementary character.
  return withHead(head.replace(/[\uD800-\uDBFF]$/, ""))
}

/**
 * The newest reports that fit, both bounds enforced: count and bytes.
 *
 * Each record is measured once and the budget accumulated, rather than
 * re-serializing the whole log per eviction — during a storm this runs on
 * every append.
 */
export const bounded = (records: ReadonlyArray<ClientErrorRecord>): Array<ClientErrorRecord> => {
  const kept: Array<ClientErrorRecord> = []
  // The brackets cost two bytes. Only adjacent records need a comma.
  let used = 2
  for (const record of records.slice(0, CLIENT_ERROR_LOG_LIMIT)) {
    const cost = sizeOf(record) + (kept.length > 0 ? 1 : 0)
    // The newest report is kept whatever it costs: a log that answers
    // nothing because one report was too big has failed at its only job.
    if (kept.length > 0 && used + cost > CLIENT_ERROR_LOG_MAX_BYTES) break
    kept.push(record)
    used += cost
  }
  return kept
}

/** Every deployment shares one log; the name is fixed so any request finds it. */
export const CLIENT_ERROR_LOG_NAME = "client-errors"

export class ClientErrorLog {
  constructor(private readonly ctx: { readonly storage: ClientErrorStorage }) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    switch (url.pathname) {
      case "/append": {
        const record = (await request.json().catch(() => undefined)) as ClientErrorRecord | undefined
        if (record === undefined) return new Response("bad record", { status: 400 })
        // Read only after the request body completes. Another append could
        // finish during that wait, leaving an earlier snapshot stale.
        const stored = (await this.ctx.storage.get<ReadonlyArray<ClientErrorRecord>>(LOG_KEY)) ?? []
        const next = bounded([capRecord(record), ...stored])
        await this.ctx.storage.put(LOG_KEY, next)
        return new Response(JSON.stringify({ status: "ok", kept: next.length }), {
          headers: { "content-type": "application/json" }
        })
      }
      case "/read": {
        const stored = (await this.ctx.storage.get<ReadonlyArray<ClientErrorRecord>>(LOG_KEY)) ?? []
        const asked = Number(url.searchParams.get("limit") ?? CLIENT_ERROR_LOG_LIMIT)
        const limit = Number.isInteger(asked) && asked > 0
          ? Math.min(asked, CLIENT_ERROR_LOG_LIMIT)
          : CLIENT_ERROR_LOG_LIMIT
        return new Response(
          JSON.stringify({ status: "ok", total: stored.length, reports: stored.slice(0, limit) }),
          { headers: { "content-type": "application/json" } }
        )
      }
      default:
        return new Response("not found", { status: 404 })
    }
  }
}

/**
 * Record one report. Never throws and never blocks the answer to the client:
 * a browser that just hit an error is not helped by the report failing too.
 * With no namespace bound (local dev, the stub stack) this is a no-op and the
 * handler's `console.error` remains the only trace, as it always was.
 */
export const appendClientError = async (
  logs: ClientErrorNamespace | undefined,
  record: ClientErrorRecord
): Promise<void> => {
  if (logs === undefined) return
  try {
    const stub = logs.get(logs.idFromName(CLIENT_ERROR_LOG_NAME))
    const response = await stub.fetch(new Request("https://client-errors.internal/append", {
      method: "POST",
      body: JSON.stringify(record)
    }))
    if (response.ok) return
  } catch {
    // Keep accepting reports even if the log is down.
  }
  console.warn("client-error: storage unavailable")
}

const isRecord = (row: unknown): row is ClientErrorRecord =>
  typeof row === "object" && row !== null && "report" in row &&
  "at" in row && typeof row.at === "string" &&
  (!("page" in row) || typeof row.page === "string") &&
  (!("userAgent" in row) || typeof row.userAgent === "string")

/** The stored reports, newest first. A failed read must never look like a healthy, empty log. */
export const readClientErrors = async (
  logs: ClientErrorNamespace | undefined,
  limit?: number
): Promise<{ readonly total: number; readonly reports: ReadonlyArray<ClientErrorRecord> }> => {
  if (logs === undefined) return { total: 0, reports: [] }
  const stub = logs.get(logs.idFromName(CLIENT_ERROR_LOG_NAME))
  const take = limit !== undefined && Number.isInteger(limit) && limit > 0 ? limit : CLIENT_ERROR_LOG_LIMIT
  const query = `?limit=${take}`
  const { status, total, reports } = await readAdminObject((signal) =>
    stub.fetch(new Request("https://client-errors.internal/read" + query, { signal }))
  )
  if (
    status !== "ok" || typeof total !== "number" || !Number.isInteger(total) ||
    total < 0 || total > CLIENT_ERROR_LOG_LIMIT ||
    !Array.isArray(reports) || !reports.every(isRecord) ||
    reports.length !== Math.min(total, take)
  ) {
    throw new Error("Invalid client error log response.")
  }
  return { total, reports }
}
