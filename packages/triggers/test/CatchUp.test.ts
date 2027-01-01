import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import { describe, expect, it } from "vitest"
import * as CatchUp from "../src/CatchUp.ts"
import * as Cron from "../src/Cron.ts"

const outcome = (effect: ReturnType<typeof CatchUp.occurrences>) => {
  const result = Effect.runSync(Effect.result(effect))
  return Result.isFailure(result) ? result.failure.code : result.success.map((date) => date.getTime())
}

describe("CatchUp", () => {
  const from = new Date("2026-01-01T00:00:00.000Z")
  const now = new Date("2026-01-01T03:00:00.000Z")

  it("implements none, one, and all chronologically", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 * * * *", "UTC"))
    expect(await Effect.runPromise(CatchUp.occurrences("none", 3, from, now, cron))).toEqual([])
    expect(await Effect.runPromise(CatchUp.occurrences("one", 3, from, now, cron))).toEqual([
      new Date("2026-01-01T03:00:00.000Z")
    ])
    expect(await Effect.runPromise(CatchUp.occurrences("all", 3, from, now, cron))).toEqual([
      new Date("2026-01-01T01:00:00.000Z"),
      new Date("2026-01-01T02:00:00.000Z"),
      new Date("2026-01-01T03:00:00.000Z")
    ])
  })

  it("bounds all catch-up work", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 * * * *", "UTC"))
    const exit = await Effect.runPromiseExit(CatchUp.occurrences("all", 2, from, now, cron))
    expect(exit._tag).toBe("Failure")
  })

  it("selects exactly the owed ticks across a year boundary or fails the whole backlog", () => {
    const cron = Effect.runSync(Cron.parse("0,7,58 * * * *", "UTC"))
    // Complete timetable in the window, independent of the cron iterator.
    const ticks = [
      Date.parse("2025-12-31T23:58:00Z"),
      Date.parse("2026-01-01T00:00:00Z"),
      Date.parse("2026-01-01T00:07:00Z")
    ]
    const endpoints = ticks.flatMap((tick) => [tick - 1, tick, tick + 1])
    for (const last of [undefined, ...endpoints]) {
      for (const end of endpoints) {
        const owed = ticks.filter((tick) => last !== undefined && last < tick && tick <= end)
        const selected = { none: [], one: owed.slice(-1), all: owed }
        const start = last === undefined ? undefined : new Date(last)
        for (const policy of ["none", "one", "all"] as const) {
          const expected = selected[policy]
          for (const limit of [1, 2, 3]) {
            const actual = outcome(CatchUp.occurrences(policy, limit, start, new Date(end), cron))
            expect(actual, JSON.stringify({ last, end, policy, limit })).toEqual(
              expected.length > limit ? "catch_up_bound_exceeded" : expected
            )
          }
        }
      }
    }
  })

  it("allows a zero bound for all until the first missed tick", () => {
    const cron = Effect.runSync(Cron.parse("0 * * * *", "UTC"))
    const before = new Date(now.getTime() - 1)
    expect(outcome(CatchUp.occurrences("all", 0, before, before, cron))).toEqual([])
    expect(outcome(CatchUp.occurrences("all", 0, before, now, cron))).toBe("catch_up_bound_exceeded")
  })

  it("rejects invalid catch-up bounds even with no missed ticks", () => {
    const cron = Effect.runSync(Cron.parse("0 * * * *", "UTC"))
    for (const policy of ["one", "all"] as const) {
      for (const limit of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        const actual = outcome(CatchUp.occurrences(policy, limit, now, now, cron))
        expect(actual, `${policy} with maxCatchUp=${limit}`).toBe("catch_up_bound_exceeded")
      }
    }
  })

  it("catches up at local 09:00 across the spring DST change", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 9 * * *", "America/New_York"))
    const last = new Date("2026-03-06T14:00:00Z")
    const end = new Date("2026-03-08T13:00:00Z")
    const missed = await Effect.runPromise(CatchUp.occurrences("all", Number.MAX_SAFE_INTEGER, last, end, cron))
    expect(missed).toEqual([new Date("2026-03-07T14:00:00Z"), end])
  })
})
