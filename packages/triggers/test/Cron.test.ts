import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import * as Cron from "../src/Cron.ts"

describe("Cron", () => {
  it("uses Effect cron timezone scheduling", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 9 * * *", "America/New_York"))
    expect(Cron.next(cron, new Date("2026-01-01T13:00:00.000Z")).toISOString()).toBe("2026-01-01T14:00:00.000Z")
  })

  it("reports invalid expressions as typed errors", async () => {
    const exit = await Effect.runPromiseExit(Cron.parse("not cron"))
    expect(exit._tag).toBe("Failure")
  })

  it("stops at the earliest two occurrences when later hours are also in range", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 * * * *", "UTC"))
    const start = new Date("2026-01-01T00:00:00.000Z")
    const end = new Date("2026-01-01T04:00:00.000Z")
    expect(Cron.occurrencesBetween(cron, start, end, 2)).toEqual([
      new Date("2026-01-01T01:00:00.000Z"),
      new Date("2026-01-01T02:00:00.000Z")
    ])
  })

  it("agrees with an hourly UTC grid at interval and limit boundaries", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 * * * *", "UTC"))
    const hour = 3_600_000
    const midnight = Date.UTC(2026, 0, 1)
    const grid = [0, 1, 2, 3, 4].map((n) => new Date(midnight + n * hour))
    expect(Cron.occurrencesBetween(cron, new Date(midnight), new Date(midnight + hour), -1)).toEqual([])
    for (const offset of [-1, 0, 1, 999]) {
      const from = new Date(midnight + hour + offset)
      for (const end of [-1, 0, 1, 999]) {
        const to = new Date(midnight + 3 * hour + end)
        const expected = grid.filter((at) => at > from && at <= to)
        expect(Cron.previousAtOrBefore(cron, to)).toEqual(expected.at(-1))
        for (const limit of [0, 1, 2, 3, 4]) {
          expect(Cron.occurrencesBetween(cron, from, to, limit)).toEqual(expected.slice(0, limit))
        }
      }
    }
  })

  it("selects only occurrences within the requested interval", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 * * * *", "UTC"))
    expect(Cron.occurrencesBetween(cron, new Date("2026-01-01T00:00:00.000Z"), new Date("2026-01-01T02:00:00.000Z")))
      .toEqual([
        new Date("2026-01-01T01:00:00.000Z"),
        new Date("2026-01-01T02:00:00.000Z")
      ])
  })
})

describe("Cron.previousAtOrBefore", () => {
  it("returns the scheduled instant within a matching second", async () => {
    const cron = await Effect.runPromise(Cron.parse("0 * * * *", "UTC"))
    expect(Cron.previousAtOrBefore(cron, new Date("2026-01-01T02:00:00.500Z"))).toEqual(
      new Date("2026-01-01T02:00:00.000Z")
    )
  })
})
