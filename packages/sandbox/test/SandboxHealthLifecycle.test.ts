import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { ProviderError } from "../src/RemoteChildProcessSpawner/ProviderError.ts"
import * as SandboxHealth from "../src/SandboxHealth/index.ts"

const replies = ["success", "aborted", "timeout", "unavailable", "spawn_error", "unknown"] as const

// An explicit provider "timeout" is a reply. Only losing the race to the local timer
// makes a sandbox unresponsive.
const model = (arrival: number, deadline: number, reply: typeof replies[number], message: string) => {
  if (deadline < arrival) {
    return {
      at: deadline,
      exit: "interrupted",
      state: { _tag: "Unhealthy", component: "sandbox", reason: "unresponsive" }
    }
  }
  if (reply === "success") return { at: arrival, exit: "Success", state: { _tag: "Healthy" } }
  return {
    at: arrival,
    exit: "Failure",
    state: { _tag: "Unhealthy", component: "sandbox", reason: "ping_failed", message }
  }
}

describe("SandboxHealth check lifecycle", () => {
  // Odd arrival times and even deadlines give both orders without assuming a tie breaker.
  it.each([2, 4, 6])(
    "settles on the first event and releases the ping at a %i ms deadline",
    (deadline) =>
      Effect.runPromise(
        Effect.gen(function*() {
          for (const arrival of [1, 3, 5, 7]) {
            for (const reply of replies) {
              const scenario = `${reply} at ${arrival} ms, deadline ${deadline} ms`
              const expected = model(arrival, deadline, reply, scenario)
              const exits: Array<string> = []
              const answer = reply === "success"
                ? Effect.void
                : Effect.fail(new ProviderError({ code: reply, message: scenario }))
              const ping = Effect.sleep(arrival).pipe(
                Effect.andThen(answer),
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    exits.push(Exit.hasInterrupts(exit) ? "interrupted" : exit._tag)
                  })
                )
              )
              const check = yield* SandboxHealth.make({ ping }, { deadline }).check.pipe(Effect.forkChild)

              yield* TestClock.adjust(expected.at - 1)
              expect(check.pollUnsafe(), scenario).toBeUndefined()
              expect(exits, scenario).toEqual([])
              yield* TestClock.adjust(1)
              expect(check.pollUnsafe(), scenario).toBeDefined()
              expect(yield* Fiber.join(check), scenario).toMatchObject(expected.state)
              expect(exits, scenario).toEqual([expected.exit])
            }
          }
        }).pipe(Effect.provide(TestClock.layer()))
      )
  )

  it("isolates caller interruption, a concurrent deadline and a subsequent recovery", () =>
    Effect.runPromise(
      Effect.gen(function*() {
        let started = 0
        const stopped: Array<number> = []
        const ping = Effect.suspend(() => {
          const id = ++started
          if (id === 3) return Effect.void
          return Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                stopped.push(id)
              })
            )
          )
        })
        const service = SandboxHealth.make({ ping }, { deadline: 5 })
        const first = yield* service.check.pipe(Effect.forkChild)
        yield* TestClock.adjust(2)
        const second = yield* service.check.pipe(Effect.forkChild)
        yield* TestClock.adjust(1)
        expect(started).toBe(2)

        // Cancel at t=3, then cross the first deadline (t=5) but not the second (t=7).
        yield* Fiber.interrupt(first)
        expect(Exit.hasInterrupts(yield* Fiber.await(first))).toBe(true)
        expect(stopped).toEqual([1])
        yield* TestClock.adjust(3)
        expect(second.pollUnsafe()).toBeUndefined()
        expect(stopped).toEqual([1])
        yield* TestClock.adjust(1)
        expect(second.pollUnsafe()).toBeDefined()
        expect(yield* Fiber.join(second)).toMatchObject({ _tag: "Unhealthy", reason: "unresponsive" })

        expect(yield* service.check).toBeInstanceOf(SandboxHealth.Healthy)
        expect(started).toBe(3)
        expect(stopped).toEqual([1, 2])
      }).pipe(Effect.provide(TestClock.layer()))
    ))
})
