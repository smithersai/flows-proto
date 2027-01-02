import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { spendTurn, turnLimitResponse, TurnRateLimiter } from "./turnLimit"
import type { TurnBudget, TurnLimitStorage } from "./turnLimit"

// The published allowance, independent of the implementation's constants.
const allowance = 1_000
const hour = 3_600_000
const start = Date.parse("2026-08-18T12:34:56.789Z")

const bucket = (used: number) => {
  const data = new Map<string, unknown>()
  if (used > 0) data.set("window", { start, count: used })
  let writes = 0
  const storage: TurnLimitStorage = {
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    put: async (key, value) => {
      writes += 1
      data.set(key, structuredClone(value))
    }
  }
  return {
    // Reconstruct the object between requests so only durable writes survive.
    fetch: (request: Request) => new TurnRateLimiter({ storage }).fetch(request),
    writes: () => writes
  }
}

type Operation = "spend" | "peek"

// Partition the entire history of attempts, including refusals, into hours
// anchored at the first attempt in each group. A peek asks where a hypothetical
// attempt would rank but never joins the history. Only ranks 1..1000 can spend.
const budgetAt = (attempts: ReadonlyArray<number>, now: number, operation: Operation): TurnBudget => {
  const times = [...attempts, now]
  let first = 0
  for (let index = 1; index < times.length; index += 1) {
    if (times[index] >= times[first] + hour) first = index
  }
  const rank = times.length - first
  if (rank > allowance) return { allowed: false, remaining: 0, retryAt: times[first] + hour }
  return { allowed: true, remaining: allowance - rank + (operation === "peek" ? 1 : 0) }
}

describe("fixed turn windows across Durable Object restarts", () => {
  afterEach(() => setSystemTime())

  const steps = [0, 1, hour - 1, hour, hour + 1].flatMap((delay) =>
    (["peek", "spend"] as const).map((operation) => ({ delay, operation }))
  )

  const histories = steps.flatMap((a) => steps.flatMap((b) => steps.map((c) => [a, b, c])))

  for (const used of [0, allowance - 2, allowance - 1, allowance]) {
    test(`every three-request history starting with ${used} calls spent`, async () => {
      for (const history of histories) {
        const limiter = bucket(used)
        const attempts = Array<number>(used).fill(start)
        const context = JSON.stringify({ used, history })
        let now = start
        for (const { delay, operation } of history) {
          now += delay
          setSystemTime(new Date(now))
          const expected = budgetAt(attempts, now, operation)
          const before = limiter.writes()
          const method = operation === "spend" ? "POST" : "GET"
          const response = await limiter.fetch(new Request(`https://turn-limit.internal/${operation}`, { method }))
          expect(response.status, context).toBe(200)
          expect(await response.json(), context).toStrictEqual(expected)
          expect(limiter.writes() - before, context).toBe(operation === "spend" && expected.allowed ? 1 : 0)
          if (operation === "spend") attempts.push(now)
        }
      }
    })
  }

  test("a refusal without a reset time gives the same full hour in the header and body", async () => {
    setSystemTime(new Date(start))
    const response = turnLimitResponse({ allowed: false, remaining: 0 }, {})
    expect(response.headers.get("retry-after")).toBe("3600")
    expect(await response.json()).toMatchObject({ retryAt: new Date(start + hour).toISOString() })
  })

  test("the refusal keeps the absolute reset while Retry-After rounds up at response time", async () => {
    const limiter = bucket(allowance)
    setSystemTime(new Date(start))
    const denied = await spendTurn({ idFromName: (name) => name, get: () => limiter }, "will")
    const reset = start + hour
    expect(denied).toStrictEqual({ allowed: false, remaining: 0, retryAt: reset })

    for (const [msLeft, seconds] of [
      [60_001, 61],
      [60_000, 60],
      [1_001, 2],
      [1_000, 1],
      [1, 1],
      [0, 1],
      [-1, 1]
    ]) {
      setSystemTime(new Date(reset - msLeft))
      const response = turnLimitResponse(denied, { "cross-origin-opener-policy": "same-origin" })
      expect(response.status).toBe(429)
      expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin")
      expect(response.headers.get("retry-after")).toBe(String(seconds))
      expect(await response.json()).toMatchObject({
        code: "turn_rate_limited",
        retryAt: new Date(reset).toISOString()
      })
    }
  })
})
