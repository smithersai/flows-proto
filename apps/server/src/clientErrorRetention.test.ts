import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { appendClientError, bounded, capRecord, ClientErrorLog, readClientErrors } from "./clientErrorLog"
import type { ClientErrorStorage } from "./clientErrorLog"

const logBytes = 96 * 1024
const recordBytes = 4 * 1024
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8")

// Fill a record to an exact serialized size, including JSON escapes. Use ASCII
// for the last few bytes when the next whole character would overshoot.
const record = (at: number, size: number, unit: string) => {
  const row = { at: new Date(at).toISOString(), report: "" }
  const room = size - bytes(row)
  const width = bytes(unit) - 2
  row.report = unit.repeat(Math.floor(room / width)) + "x".repeat(room % width)
  return Object.freeze(row)
}

const prefix = (count: number, size: number, unit: string) => {
  const available = size - (count + 1) // brackets and commas
  const each = Math.floor(available / count)
  return Array.from({ length: count }, (_, index) =>
    record(count - index, each + (index < available % count ? 1 : 0), unit)
  )
}

describe("client error retention at the serialized byte boundaries", () => {
  for (const unit of ["a", "例", "🌐", "\n", '"']) {
    test(`the whole JSON array stays bounded and newest first for ${JSON.stringify(unit)}`, () => {
      for (const count of [24, 199, 200, 201]) {
        for (const delta of [-1, 0, 1]) {
          const rows = prefix(count, logBytes + delta, unit)
          expect(bytes(rows)).toBe(logBytes + delta)
          // A small older report could fit in the gap left by an eviction.
          // It must never leapfrog a newer report that did not fit.
          const input = Object.freeze([...rows, record(0, 64, "z")])
          const kept = bounded(input)
          expect(kept).toStrictEqual(input.slice(0, kept.length))
          expect(kept.length).toBeLessThanOrEqual(200)
          expect(bytes(kept)).toBeLessThanOrEqual(logBytes)
          // Measure whole prefixes independently of the running byte counter.
          if (kept.length < 200 && kept.length < input.length) {
            expect(bytes(input.slice(0, kept.length + 1))).toBeGreaterThan(logBytes)
          }
        }
      }
    })

    test(`a report made of ${JSON.stringify(unit)} changes only above 4 KiB`, () => {
      for (const delta of [-1, 0, 1]) {
        const input = record(1, recordBytes + delta, unit)
        expect(bytes(input)).toBe(recordBytes + delta)
        const capped = capRecord(input)
        if (delta <= 0) {
          expect(capped).toStrictEqual(input)
        } else {
          expect(bytes(capped)).toBeLessThanOrEqual(recordBytes)
          expect(capped.at).toBe(input.at)
          const marker = `… [truncated from ${input.report.length} characters]`
          const text = String(capped.report)
          expect(text).toEndWith(marker)
          const head = text.slice(0, -marker.length)
          expect(head).toStartWith(unit)
          // A complete Unicode prefix survives a UTF-8 round trip unchanged.
          expect(Buffer.from(head, "utf8").toString("utf8")).toBe(head)
          expect(text).toBe(input.report.slice(0, head.length) + marker)
        }
      }
    })
  }

  test("metadata can use spare space until the whole record crosses 4 KiB", () => {
    const row = { at: new Date(0).toISOString(), page: "/app", userAgent: "test", report: { message: "boom" } }
    for (const field of ["page", "userAgent"] as const) {
      const full = { ...row, [field]: row[field] + "x".repeat(recordBytes - bytes(row)) }
      expect(bytes(full)).toBe(recordBytes)
      expect(capRecord(full)).toStrictEqual(full)

      const capped = capRecord({ ...full, [field]: full[field] + "x" })
      expect(bytes(capped)).toBeLessThanOrEqual(recordBytes)
      expect(capped[field]).toStartWith(row[field])
      expect(capped[field]).toEndWith("…")
      expect({ ...capped, [field]: row[field] }).toStrictEqual(row)
    }
  })

  test("one large append evicts multiple old reports and paged reads retain the full count", async () => {
    const previous = prefix(199, logBytes - 1, "例")
    const data = new Map<string, unknown>([["reports", previous]])
    const storage: ClientErrorStorage = {
      get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
      put: async (key, value) => void data.set(key, structuredClone(value))
    }
    const logs = { idFromName: (name: string) => name, get: () => new ClientErrorLog({ storage }) }
    const newest = record(200, recordBytes, "🌐")
    await appendClientError(logs, newest)

    // Find the longest fitting prefix by serializing each candidate as a whole.
    const expected = [newest, ...previous]
    while (bytes(expected) > logBytes) expected.pop()
    expect(await readClientErrors(logs)).toStrictEqual({ total: expected.length, reports: expected })
    expect(await readClientErrors(logs, 2)).toStrictEqual({ total: expected.length, reports: expected.slice(0, 2) })
  })
})
