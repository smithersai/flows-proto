import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { describe, expect, it } from "vitest"
import * as AttemptAdmission from "../src/internal/AttemptAdmission.ts"

// Each of the three queued callers can cancel before owner interruption,
// cancel during owner cleanup, or remain queued through the handoff.
const choices = ["before", "during", "keep"] as const
const schedules = choices.flatMap((first) =>
  choices.flatMap((second) => choices.map((third) => ({ cancellations: [first, second, third] })))
)

describe("AttemptAdmission handoff after owner interruption", () => {
  it.each(schedules)(
    "keeps one permit across waiter cancellations $cancellations",
    ({ cancellations }) =>
      Effect.runPromise(Effect.gen(function*() {
        const admission = AttemptAdmission.makeUnsafe()
        const ownerStarted = yield* Deferred.make<void>()
        const cleanupStarted = yield* Deferred.make<void>()
        const finishCleanup = yield* Deferred.make<void>()
        const successorStarted = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const entered: Array<number> = []
        let active = 0
        let peak = 0

        const owner = yield* admission.withPermit("key")(
          Deferred.succeed(ownerStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(cleanupStarted, undefined).pipe(Effect.andThen(Deferred.await(finishCleanup)))
            )
          )
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(ownerStarted)

        const dispatch = (id: number) =>
          admission.withPermit("key")(Effect.gen(function*() {
            entered.push(id)
            active++
            peak = Math.max(peak, active)
            yield* Deferred.succeed(successorStarted, undefined)
            yield* Deferred.await(release)
            yield* Effect.yieldNow
            active--
            return id
          })).pipe(Effect.forkChild({ startImmediately: true }))

        const queued = yield* Effect.forEach(cancellations, (_, id) => dispatch(id))
        const cancel = (when: "before" | "during") =>
          Effect.forEach(queued, (fiber, id) => cancellations[id] === when ? Fiber.interrupt(fiber) : Effect.void)

        yield* cancel("before")
        const stopping = yield* Fiber.interrupt(owner).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(cleanupStarted)
        yield* cancel("during")
        const during = yield* dispatch(3)
        yield* Effect.yieldNow
        // Release the uninterruptible finalizer before asserting, even on a bad handoff.
        const duringCleanup = [...entered]
        yield* Deferred.succeed(finishCleanup, undefined)
        yield* Fiber.join(stopping)
        yield* Deferred.await(successorStarted)
        const late = yield* dispatch(4)
        yield* Effect.yieldNow
        const duringSuccessor = [...entered]
        yield* Deferred.succeed(release, undefined)

        const exits = yield* Effect.forEach([...queued, during, late], (fiber) => Fiber.await(fiber))
        const ownerExit = yield* Fiber.await(owner)
        expect(Exit.isFailure(ownerExit) && Cause.hasInterruptsOnly(ownerExit.cause)).toBe(true)
        expect(duringCleanup).toEqual([])
        expect(peak).toBe(1)
        expect(duringSuccessor).toHaveLength(1)
        expect(duringSuccessor).not.toContain(4)
        // No FIFO assumption. Exactly the uncancelled calls must enter once.
        const expected = cancellations.flatMap((choice, id) => choice === "keep" ? [id] : []).concat(3, 4)
        expect(entered.sort((a, b) => a - b)).toEqual(expected)
        for (const [id, exit] of exits.entries()) {
          if (expected.includes(id)) {
            expect(Exit.isSuccess(exit) && exit.value).toBe(id)
          } else {
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          }
        }
      }))
  )
})
