import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import * as MapReduce from "../src/MapReduce.ts"

describe("MapReduce.run", () => {
  it.each([1, 2, 3])(
    "respects concurrency %i across five shards",
    (concurrency) =>
      Effect.runPromise(Effect.gen(function*() {
        let active = 0
        let peak = 0
        const input = { shards: [1, 2, 3, 4, 5] }
        const result = yield* MapReduce.run(input, {
          concurrency,
          onEmpty: "succeed",
          map: ({ shard }) =>
            Effect.gen(function*() {
              peak = Math.max(peak, ++active)
              // Give the other runnable workers a chance to enter before leaving.
              yield* Effect.yieldNow
              active--
              return shard
            }),
          reduce: ({ mapped }) => Effect.succeed({ active, mapped })
        })

        expect(peak).toBeLessThanOrEqual(concurrency)
        expect(result).toEqual({ active: 0, mapped: input.shards })
      }))
  )

  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0]
  ])(
    "reduces once in shard order when workers finish %i, %i, %i",
    (first, second, third) =>
      Effect.runPromise(Effect.gen(function*() {
        const input = { shards: ["a", "b", "a"], batch: "orders" }
        const firstDone = yield* Deferred.make<void>()
        const secondDone = yield* Deferred.make<void>()
        const events: Array<unknown> = []

        const result = yield* MapReduce.run(input, {
          concurrency: 3,
          onEmpty: "fail",
          map: ({ shard, index, input }) =>
            Effect.gen(function*() {
              // Each worker waits for its predecessor, independent of scheduling.
              if (index === second) yield* Deferred.await(firstDone)
              if (index === third) yield* Deferred.await(secondDone)
              events.push(index)
              if (index === first) yield* Deferred.succeed(firstDone, undefined)
              if (index === second) yield* Deferred.succeed(secondDone, undefined)
              return `${input.batch}:${index}:${shard}`
            }),
          reduce: (state) => {
            events.push(state)
            return Effect.succeed(state.mapped.join("|"))
          }
        })

        const mapped = input.shards.map((shard, index) => `${input.batch}:${index}:${shard}`)
        expect(events).toEqual([first, second, third, { input, mapped }])
        expect(result).toBe(mapped.join("|"))
      }))
  )

  it("interrupts the other active mapper on failure without starting queued work or reducing", () =>
    Effect.runPromise(Effect.gen(function*() {
      const ready = yield* Deferred.make<void>()
      const failure = { shard: "failed" }
      const started: Array<string> = []
      let interrupted = false
      let reductions = 0

      const task = MapReduce.run({ shards: ["failed", "blocked", "queued"] }, {
        concurrency: 2,
        onEmpty: "reduce",
        map: ({ shard }) =>
          Effect.gen(function*() {
            started.push(shard)
            if (shard === "failed") {
              yield* Deferred.await(ready)
              return yield* Effect.fail(failure)
            }
            if (shard === "blocked") {
              const wait = Effect.andThen(Deferred.succeed(ready, undefined), Effect.never)
              return yield* Effect.onInterrupt(wait, () =>
                Effect.sync(() => {
                  interrupted = true
                }))
            }
            return shard
          }),
        reduce: () => Effect.succeed(++reductions)
      })

      expect(yield* Effect.flip(task)).toBe(failure)
      expect(started.sort()).toEqual(["blocked", "failed"])
      expect(interrupted).toBe(true)
      expect(reductions).toBe(0)
    })))
})
