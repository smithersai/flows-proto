/**
 * Progress guarantees of the in-memory engine for runs no caller is polling:
 * handoffs are followed, wakes are not lost, and cancellation settles.
 */
import { describe, expect, it } from "@effect/vitest"
import { Action, DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Cause, Effect, Exit, Option, Scheduler, Schema } from "effect"
import type * as Crypto from "effect/Crypto"
import * as Latch from "effect/Latch"
import type * as Scope from "effect/Scope"
import { FlowEngine } from "../src/index.ts"
import { withCrypto } from "./Crypto.ts"

const effect = (
  name: string,
  body: () => Effect.Effect<void, unknown, Crypto.Crypto | FlowRuntime.FlowRuntime | Scope.Scope>
) => it.effect(name, () => withCrypto(body().pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))))

const make = <const Tag extends string>(tag: Tag) =>
  Flow.make(tag, {
    payload: { id: Schema.String },
    success: Schema.String,
    body: () => Node.succeed("unused")
  })

/** Polls until the run reports `tag`, bounded by scheduler turns. */
const reaches = (flow: ReturnType<typeof make>, executionId: string, tag: string) =>
  Effect.gen(function*() {
    const runtime = yield* FlowRuntime.FlowRuntime
    let seen = "Pending"
    for (let index = 0; index < 200 && seen !== tag; index++) {
      yield* Effect.yieldNow
      const result = yield* runtime.poll(flow, executionId)
      seen = Option.isSome(result) ? result.value._tag : "Pending"
    }
    expect(seen).toBe(tag)
  })

const gate = DurableDeferred.make("Liveness/gate", { success: Schema.String })

const openGate = (flow: Flow.Any, executionId: string) =>
  DurableDeferred.succeed(gate, {
    token: DurableDeferred.tokenFromExecutionId(gate, { flow, executionId }),
    value: "opened"
  })

describe("in-memory engine liveness", () => {
  effect("re-drives a run whose deferred completed before it parked", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const flow = make("Liveness/late-park")
      const parking = Latch.makeUnsafe()
      const release = Latch.makeUnsafe()
      yield* runtime.register(flow, () =>
        DurableDeferred.await(gate).pipe(
          Effect.ensuring(Effect.gen(function*() {
            yield* parking.open
            yield* release.await
          }))
        ))
      yield* flow.execute({ id: "x" }, { executionId: "late-park", discard: true })
      yield* parking.await
      yield* openGate(flow, "late-park")
      yield* release.open
      yield* reaches(flow, "late-park", "Complete")
    }))

  effect("preserves a new wait when a wake overtakes the earlier round observer", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const flow = make("Liveness/two-waits")
      const second = DurableDeferred.make("Liveness/second", { success: Schema.String })
      const drives = new Map<string, number>()
      yield* runtime.register(flow, (_, id) =>
        Effect.gen(function*() {
          drives.set(id, (drives.get(id) ?? 0) + 1)
          yield* DurableDeferred.await(gate)
          return yield* DurableDeferred.await(second)
        }))
      // Give the observer a small operation budget so it can yield between
      // seeing a suspended result and checking for a missed wake.
      for (const budget of [3, 5, 8, 13]) {
        const executionId = "two-waits-" + budget
        yield* flow.execute({ id: "x" }, { executionId, discard: true }).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)
        )
        yield* reaches(flow, executionId, "Suspended")
        yield* openGate(flow, executionId)
        yield* reaches(flow, executionId, "Suspended")
        yield* DurableDeferred.succeed(second, {
          token: DurableDeferred.tokenFromExecutionId(second, { flow, executionId }),
          value: "done"
        })
        yield* reaches(flow, executionId, "Complete")
        expect(drives.get(executionId)).toBe(3)
      }
    }))

  effect("follows a discarded handoff after the first round parked and woke", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const flow = make("Liveness/waking-handoff")
      const rounds: Array<string> = []
      yield* runtime.register(flow, ({ id }) =>
        Effect.gen(function*() {
          if (id === "first") {
            yield* DurableDeferred.await(gate)
            const instance = yield* FlowRuntime.FlowInstance
            instance.handoff = new Flow.Handoff({ flow: flow._tag, payload: { id: "last" } })
          }
          rounds.push(id)
          return id
        }))
      yield* flow.execute({ id: "first" }, { executionId: "waking-handoff", discard: true })
      yield* reaches(flow, "waking-handoff", "Suspended")
      yield* openGate(flow, "waking-handoff")
      for (let index = 0; index < 200 && rounds.length < 2; index++) yield* Effect.yieldNow
      expect(rounds).toEqual(["first", "last"])
    }))

  effect("wakes every parent of a child that was started without one", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const child = make("Liveness/child")
      const parent = make("Liveness/parent")
      yield* runtime.register(child, () => DurableDeferred.await(gate))
      yield* runtime.register(parent, () => Effect.orDie(child.execute({ id: "c" }, { executionId: "child" })))
      yield* child.execute({ id: "c" }, { executionId: "child", discard: true })
      yield* reaches(child, "child", "Suspended")
      yield* parent.execute({ id: "a" }, { executionId: "parent-a", discard: true })
      yield* parent.execute({ id: "b" }, { executionId: "parent-b", discard: true })
      yield* reaches(parent, "parent-a", "Suspended")
      yield* reaches(parent, "parent-b", "Suspended")
      yield* openGate(child, "child")
      yield* reaches(parent, "parent-a", "Complete")
      yield* reaches(parent, "parent-b", "Complete")
    }))

  effect("wakes the parent of a child that suspended in a later round", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const child = make("Liveness/later-child")
      const parent = make("Liveness/later-parent")
      let laterRound = ""
      yield* runtime.register(child, ({ id }, executionId) =>
        Effect.gen(function*() {
          if (id === "first") {
            const instance = yield* FlowRuntime.FlowInstance
            instance.handoff = new Flow.Handoff({ flow: child._tag, payload: { id: "last" } })
            return "unused"
          }
          laterRound = executionId
          return yield* DurableDeferred.await(gate)
        }))
      yield* runtime.register(
        parent,
        () => Effect.orDie(child.execute({ id: "first" }, { executionId: "later-child" }))
      )
      yield* parent.execute({ id: "p" }, { executionId: "later-parent", discard: true })
      yield* reaches(parent, "later-parent", "Suspended")
      yield* openGate(child, laterRound)
      yield* reaches(parent, "later-parent", "Complete")
    }))

  effect("wakes a parked parent when the resumed child dies without a result", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const child = make("Liveness/failing-child").annotate(Flow.CaptureDefects, false)
      const parent = make("Liveness/waiting-parent")
      yield* runtime.register(child, () => Effect.andThen(DurableDeferred.await(gate), Effect.die("child failed")))
      yield* runtime.register(parent, () => Effect.orDie(child.execute({ id: "c" }, { executionId: "failing-child" })))
      yield* parent.execute({ id: "p" }, { executionId: "waiting-parent", discard: true })
      yield* reaches(parent, "waiting-parent", "Suspended")
      yield* openGate(child, "failing-child")
      yield* reaches(parent, "waiting-parent", "Complete")
      const result = yield* parent.poll("waiting-parent")
      expect(
        Option.isSome(result) && result.value._tag === "Complete" && Exit.isFailure(result.value.exit) &&
          Cause.squash(result.value.exit.cause)
      ).toBe("child failed")
    }))

  effect("re-drives a parent whose child completed before the parent parked", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const child = make("Liveness/quick-child")
      const parent = make("Liveness/slow-parent")
      const parking = Latch.makeUnsafe()
      const release = Latch.makeUnsafe()
      yield* runtime.register(child, () => DurableDeferred.await(gate))
      yield* runtime.register(parent, () =>
        child.execute({ id: "c" }, { executionId: "quick-child" }).pipe(
          Effect.orDie,
          Effect.ensuring(Effect.gen(function*() {
            yield* parking.open
            yield* release.await
          }))
        ))
      yield* parent.execute({ id: "p" }, { executionId: "slow-parent", discard: true })
      yield* parking.await
      yield* openGate(child, "quick-child")
      yield* reaches(child, "quick-child", "Complete")
      yield* release.open
      yield* reaches(parent, "slow-parent", "Complete")
    }))

  effect("executes a keyed action again after its first dispatch was interrupted", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const flow = make("Liveness/interrupted-action")
      const started = Latch.makeUnsafe()
      let executions = 0
      const action = Action.make({
        name: "Liveness/interrupted-action/step",
        success: Schema.String,
        idempotencyKey: "liveness/interrupted-action",
        execute: Effect.suspend((): Effect.Effect<string> => {
          executions++
          return executions === 1
            ? Effect.flatMap(started.open, () => Effect.never)
            : Effect.succeed("second")
        })
      })
      yield* runtime.register(flow, () =>
        Effect.gen(function*() {
          yield* Effect.raceFirst(Effect.asVoid(action), Effect.asVoid(started.await))
          return yield* action
        }))
      expect(yield* flow.execute({ id: "x" }, { executionId: "interrupted-action" })).toBe("second")
      expect(executions).toBe(2)
    }))

  effect("settles a parked run on interruptUnsafe", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const flow = make("Liveness/parked")
      yield* runtime.register(flow, () => DurableDeferred.await(gate))
      yield* flow.execute({ id: "x" }, { executionId: "parked", discard: true })
      yield* reaches(flow, "parked", "Suspended")
      yield* runtime.interruptUnsafe(flow, "parked")
      yield* reaches(flow, "parked", "Complete")
      const result = yield* flow.poll("parked")
      expect(
        Option.isSome(result) && result.value._tag === "Complete" && Exit.isFailure(result.value.exit) &&
          Cause.hasInterruptsOnly(result.value.exit.cause)
      ).toBe(true)
    }))
})
