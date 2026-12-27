import { Cause, Deferred, Effect, Fiber } from "effect"
import { describe, expect, it } from "vitest"
import * as Runner from "../src/Runner.ts"
import * as RunnerLive from "../src/RunnerLive.ts"
import { ScorerError } from "../src/ScorerError.ts"
import * as ScoreStore from "../src/ScoreStore.ts"

describe("Runner", () => {
  const job = (identity: string, score: Runner.Job["score"] = Effect.succeed({ score: 1 })): Runner.Job => ({
    identity,
    observation: { targetStepKey: identity, scorerKey: "s" },
    score,
    at: 1
  })

  it.each([
    { concurrency: 1, first: job("interruption", Effect.interrupt) },
    { concurrency: 2, first: job("interruption", Effect.interrupt) },
    { concurrency: 1, first: job("defect") },
    { concurrency: 2, first: job("defect") }
  ])("keeps scoring after $first.identity at concurrency $concurrency", async ({ concurrency, first }) => {
    const recorded = Deferred.makeUnsafe<string>()
    const store = ScoreStore.make({
      ...ScoreStore.makeNoop(),
      recordOnce: (identity) => identity === "defect" ? Effect.die("unavailable") : Deferred.succeed(recorded, identity)
    })
    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const runner = yield* Runner.Runner
        if (concurrency === 2) {
          // Occupy one worker so the other must handle both submissions.
          const started = yield* Deferred.make<void>()
          yield* runner.submit(job("blocked", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))))
          yield* Deferred.await(started)
        }
        yield* runner.submit(first)
        yield* runner.submit(job("last"))
        return yield* Deferred.await(recorded)
      }).pipe(
        Effect.provide(RunnerLive.layer({ concurrency, capacity: 1 })),
        Effect.provideService(ScoreStore.ScoreStore, store),
        Effect.timeout("2 seconds")
      )
    )
    expect(result).toBe("last")
  })

  it("does not fail batches on store defects and still propagates interruptions", async () => {
    const store = ScoreStore.make({
      ...ScoreStore.makeNoop(),
      recordOnce: (identity) => {
        if (identity === "typed") return Effect.fail(new ScorerError({ code: "store", message: "unavailable" }))
        if (identity === "throw") throw new Error("synchronous defect")
        if (identity === "die") return Effect.die("defect")
        return Effect.interrupt
      }
    })
    await Effect.runPromise(
      Effect.gen(function*() {
        const runner = yield* Runner.Runner
        const observations = yield* runner.runBatch([job("typed"), job("die"), job("throw")])
        expect(observations.map((value) => value.targetStepKey)).toEqual(["typed", "die", "throw"])
        for (const interrupted of [job("score", Effect.interrupt), job("store")]) {
          const exit = yield* Effect.exit(runner.runBatch([interrupted]))
          expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        }
      }).pipe(
        Effect.provide(RunnerLive.layer()),
        Effect.provideService(ScoreStore.ScoreStore, store),
        Effect.timeout("2 seconds")
      )
    )
  })

  it("interrupts an active queued score when its layer closes", async () => {
    let stopped = false
    await Effect.runPromise(
      Effect.gen(function*() {
        const runner = yield* Runner.Runner
        const started = yield* Deferred.make<void>()
        const score = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              stopped = true
            })
          )
        )
        yield* runner.submit(job("running", score))
        yield* Deferred.await(started)
      }).pipe(
        Effect.provide(RunnerLive.layer()),
        Effect.provide(ScoreStore.layerNoop),
        Effect.timeout("2 seconds")
      )
    )
    expect(stopped).toBe(true)
  })

  it("preserves the observation keys and a zero timestamp without leaking the failure", () => {
    const result = Runner.inconclusive({ ...job("target"), at: 0 }, new Error("internal detail"))
    expect(result).toStrictEqual({
      targetStepKey: "target",
      scorerKey: "s",
      kind: "inconclusive",
      reason: "Scorer execution was inconclusive",
      at: 0
    })
  })

  it("turns scorer failures into typed inconclusive observations", async () => {
    const seen: Array<ScoreStore.Observation> = []
    const store = ScoreStore.make({
      record: (value) =>
        Effect.sync(() => {
          seen.push(value)
        }),
      recordOnce: (_identity, value) =>
        Effect.sync(() => {
          seen.push(value)
          return true
        }),
      observations: () => Effect.succeed([]),
      aggregate: () => Effect.succeed(undefined)
    })
    const program = Effect.gen(function*() {
      const runner = yield* Runner.Runner
      return yield* runner.runBatch([{
        identity: "job",
        observation: { targetStepKey: "t", scorerKey: "s" },
        score: Effect.fail("boom"),
        at: 1
      }])
    })
    const output = await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(RunnerLive.layer()),
          Effect.provideService(ScoreStore.ScoreStore, store)
        )
      )
    )
    expect(output[0]).toMatchObject({ kind: "inconclusive", reason: expect.stringContaining("inconclusive") })
    expect(seen).toEqual(output)
  })

  it("starts every configured worker and backpressures at the queue bound", async () => {
    const store = ScoreStore.make({
      record: () => Effect.void,
      recordOnce: () => Effect.succeed(true),
      observations: () => Effect.succeed([]),
      aggregate: () => Effect.succeed(undefined)
    })
    const program = Effect.gen(function*() {
      const runner = yield* Runner.Runner
      const release = yield* Deferred.make<void>()
      const twoEntered = yield* Deferred.make<void>()
      let entered = 0
      const job = (identity: string): Runner.Job => ({
        identity,
        observation: { targetStepKey: identity, scorerKey: "s" },
        at: 1,
        score: Effect.sync(() => {
          entered += 1
          if (entered === 2) Deferred.doneUnsafe(twoEntered, Effect.void)
        }).pipe(Effect.andThen(Deferred.await(release)), Effect.as({ score: 1 }))
      })
      yield* runner.submit(job("one"))
      yield* runner.submit(job("two"))
      yield* Deferred.await(twoEntered)
      yield* runner.submit(job("three"))
      const fourth = yield* runner.submit(job("four")).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      const blocked = yield* Effect.sync(() => fourth.pollUnsafe() === undefined)
      yield* Deferred.succeed(release, void 0)
      yield* Fiber.join(fourth)
      return { startedConcurrently: entered >= 2, blocked }
    })
    const output = await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(RunnerLive.layer({ concurrency: 2, capacity: 1 })),
          Effect.provideService(ScoreStore.ScoreStore, store)
        )
      )
    )
    expect(output).toEqual({ startedConcurrently: true, blocked: true })
  })
})

describe("Runner.makeNoop", () => {
  it("skips score execution for submitted and batched jobs", async () => {
    let executions = 0
    const job: Runner.Job = {
      identity: "disabled",
      observation: { targetStepKey: "t", scorerKey: "s" },
      at: 0,
      score: Effect.sync(() => {
        executions += 1
        return { score: 1 }
      })
    }
    const runner = Runner.makeNoop()
    const output = await Effect.runPromise(
      Effect.gen(function*() {
        yield* runner.submit(job)
        return yield* runner.runBatch([job])
      })
    )
    expect(output).toEqual([])
    expect(executions).toBe(0)
  })
})
