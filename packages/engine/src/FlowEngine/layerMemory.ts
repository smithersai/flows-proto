// Deep reviewed and polished by a human on 2026-08-10.

/**
 * A volatile, in-memory implementation of the flow runtime port.
 *
 * @since 4.0.0
 */
import { Flow, FlowRuntime } from "@smthrs/flow"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberMap from "effect/FiberMap"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import { makeInstance } from "./FlowInstance.ts"
import { makeUnsafe } from "./make.ts"

/**
 * Layer that provides an in-memory `FlowRuntime`.
 *
 * **When to use**
 *
 * Use to run tests and local development flows where durability is not
 * needed.
 *
 * **Gotchas**
 *
 * This layer keeps state only in memory and is not suitable for production
 * flows that require durability.
 *
 * @category layers
 * @since 4.0.0
 * @slop
 */
export const layerMemory: Layer.Layer<FlowRuntime.FlowRuntime> = Layer.effect(FlowRuntime.FlowRuntime)(
  Effect.gen(function*() {
    const scope = yield* Effect.scope

    type Registration = {
      readonly flow: Flow.Any
      readonly execute: (
        payload: object,
        executionId: string
      ) => Effect.Effect<unknown, unknown, FlowRuntime.FlowInstance | FlowRuntime.FlowRuntime>
      readonly scope: Scope.Scope
    }
    // Registrations of one tag stack: the last still-open one serves, and a
    // closed inner registration is spliced back out so the outer one serves
    // again — the same restore `make.register`'s declaration table performs.
    const flows = new Map<string, Array<Registration>>()

    type ExecutionState = {
      readonly payload: object
      /** Only callers actually suspended on this round need a wake. */
      readonly waiters: Set<string>
      /** A wait can become ready between its last read and the round parking. */
      readonly pending: Set<() => boolean>
      follow: Effect.Effect<void> | undefined
      instance: FlowRuntime.FlowInstance["Service"]
      fiber: Fiber.Fiber<Flow.Result<unknown, unknown>> | undefined
      /**
       * The fiber the flow body actually runs in: `Flow.intoResult` forks the
       * body as a child of the round fiber, and a normal `interrupt` targets
       * this child so the round fiber survives to CONVERT the interruption
       * into the recorded cancellation instead of dying on it.
       */
      bodyFiber: Fiber.Fiber<unknown, unknown> | undefined
    }
    const executions = new Map<string, ExecutionState>()

    // Every child execution request records an edge, including a fan-in that
    // joins an existing execution. This mirrors the durable engine's edge
    // table: keeping only the first parent would miss second-parent
    // cycles and let the participants join one another forever.
    const parents = new Map<string, Set<string>>()
    const recordParent = (
      child: string,
      parent: string
    ): Effect.Effect<void, FlowRuntime.FlowCycleDetected> =>
      Effect.suspend(() => {
        const pending: Array<readonly [string, ReadonlyArray<string>]> = [[parent, [parent]]]
        const visited = new Set<string>()
        while (pending.length > 0) {
          const [current, path] = pending.shift()!
          if (current === child) {
            return Effect.fail(
              new FlowRuntime.FlowCycleDetected({
                code: "flow_cycle_detected",
                path: [...path].reverse()
              })
            )
          }
          if (visited.has(current)) continue
          visited.add(current)
          for (const ancestor of parents.get(current) ?? []) {
            pending.push([ancestor, [...path, ancestor]])
          }
        }
        const existing = parents.get(child)
        if (existing === undefined) {
          parents.set(child, new Set([parent]))
        } else {
          existing.add(parent)
        }
        return Effect.void
      })

    type ActionState = {
      exit: Exit.Exit<Flow.Result<unknown, unknown>> | undefined
    }
    const actions = new Map<string, ActionState>()

    // Untraced because resume recursively drives suspended executions.
    const resume = Effect.fnUntraced(function*(executionId: string): Effect.fn.Return<void> {
      const state = executions.get(executionId)
      if (!state) return
      const exit = state.fiber?.pollUnsafe()
      // Suspension is the only settlement a re-drive continues from: a round
      // that completed has its answer, and one that handed off has already
      // opened the next round, so re-running either would re-run its effects.
      if (exit && exit._tag === "Success" && exit.value._tag !== "Suspended") {
        return
      } else if (state.fiber && !exit) {
        return
      }

      // The latest still-open registration serves every drive, so a re-drive
      // after an inner scoped registration of the tag closed follows the
      // outer registration exactly as `make.register`'s declaration table
      // does. With every registration closed the execution stays parked for
      // a process that registers the flow again — the durable driver takes
      // the same posture for a run that wakes where its flow is unknown.
      const entry = flows.get(state.instance.flow._tag)?.at(-1)
      if (entry === undefined) return
      const instance = makeInstance(state.instance.flow, state.instance.executionId)
      instance.interrupted = state.instance.interrupted
      state.instance = instance
      state.pending.clear()
      state.fiber = yield* entry.execute(state.payload, state.instance.executionId).pipe(
        // Runs as the forked body fiber's first instruction: it hands
        // `interrupt` the fiber the body runs in, and it answers a
        // cancellation that landed BEFORE the body started — the flag is
        // already set, so the body self-interrupts instead of dispatching
        // work whose cancellation was requested.
        (body) =>
          Effect.withFiber<unknown, unknown, FlowRuntime.FlowInstance | FlowRuntime.FlowRuntime>(
            (fiber) => {
              state.bodyFiber = fiber
              return instance.interrupted ? Effect.interrupt : body
            }
          ),
        Effect.onExit(() => {
          if (!instance.interrupted) {
            return Effect.void
          }
          instance.suspended = false
          return Effect.withFiber((fiber) => Effect.interruptible(Fiber.interrupt(fiber)))
        }),
        Flow.intoResult,
        Effect.provideService(FlowRuntime.FlowInstance, instance),
        Effect.provideService(FlowRuntime.FlowRuntime, engine),
        Effect.forkIn(entry.scope)
      )

      // Check only after the fiber settles. During a tap inside the round,
      // poll still sees it as live and a request to resume would be lost.
      yield* Fiber.await(state.fiber).pipe(
        Effect.flatMap(Effect.fnUntraced(function*(outcome) {
          // A newer drive owns its pending reads if an external wake
          // already replaced this instance.
          if (state.instance !== instance) return
          const result = Exit.isSuccess(outcome) ? outcome.value : undefined
          if (result?._tag === "Suspended") {
            if ([...state.pending].some((ready) => ready())) yield* resume(executionId)
            return
          }
          state.pending.clear()
          for (const parent of state.waiters) yield* resume(parent)
          state.waiters.clear()
          if (result?._tag === "Handoff" && state.follow) yield* state.follow
          state.follow = undefined
        })),
        Effect.forkIn(scope)
      )
    })

    // Both names can contain slashes, so preserve the tuple boundary.
    const waitId = (executionId: string, name: string) => JSON.stringify([executionId, name])
    const deferredResults = new Map<string, Exit.Exit<any, any>>()

    const clocks = yield* FiberMap.make<string>()

    const engine: FlowRuntime.FlowRuntime["Service"] = makeUnsafe({
      // Untraced because registration feeds back into the in-memory engine.
      register: Effect.fnUntraced(function*(flow, execute) {
        const registration: Registration = {
          flow,
          execute,
          scope: yield* Effect.scope
        }
        const existing = flows.get(flow._tag)
        const entries = existing ?? []
        if (existing === undefined) flows.set(flow._tag, entries)
        entries.push(registration)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            entries.splice(entries.indexOf(registration), 1)
            if (entries.length === 0) flows.delete(flow._tag)
          })
        )
      }),
      // Untraced because execution recursively invokes child flows.
      execute: Effect.fnUntraced(function*(flow, options) {
        const entry = flows.get(flow._tag)?.at(-1)
        if (!entry) {
          return yield* Effect.orDie(Effect.fail(`Flow ${flow._tag} is not registered`))
        }

        let state = executions.get(options.executionId)
        // An execution id names one run of ONE flow declaration. Joining
        // another declaration's fiber would answer that flow's result under
        // this flow's declared schemas — cross-flow result leakage — so the
        // identity clash is refused, exactly as the durable driver's
        // `ensureCreatedRun` refuses a row that belongs to a different flow
        // tag. Payload identity stays the caller's contract: a reused id
        // under the SAME declaration joins the first run.
        if (state !== undefined && state.instance.flow._tag !== flow._tag) {
          return yield* Effect.die(
            new Error(
              `execution ${options.executionId} already belongs to flow ${state.instance.flow._tag}; it cannot be reused for flow ${flow._tag}`
            )
          )
        }
        if (options.parent !== undefined) {
          yield* recordParent(options.executionId, options.parent.executionId)
        }
        if (!state) {
          state = {
            payload: options.payload,
            instance: makeInstance(flow, options.executionId),
            fiber: undefined,
            bodyFiber: undefined,
            waiters: new Set(),
            pending: new Set(),
            follow: undefined
          }
          if (options.discard) {
            // No caller is following the lineage. Rejoin the settled handoff
            // as a root caller so the usual target decoding and round budget
            // apply, without suspending a flow that discarded this one.
            const services = Context.omit(FlowRuntime.FlowInstance)(yield* Effect.context())
            state.follow = engine.execute(flow as Parameters<typeof engine.execute>[0], {
              executionId: options.executionId,
              payload: options.payload,
              suspendedRetryPolicy: flow.suspendedRetryPolicy
            }).pipe(
              Effect.updateContext((_: Context.Context<never>) => services as Context.Context<unknown>),
              Effect.forkIn(scope),
              Effect.asVoid
            )
          }
          executions.set(options.executionId, state)
          yield* resume(options.executionId)
        }
        if (options.discard) return
        const child = state
        const result = yield* Fiber.join(child.fiber!)
        if (result._tag === "Suspended") {
          // Later rounds have no new parent edge, but the caller is still
          // waiting for this particular round to complete or hand off.
          const caller = yield* Effect.serviceOption(FlowRuntime.FlowInstance)
          if (Option.isSome(caller)) {
            const parent = caller.value.executionId
            child.waiters.add(parent)
            executions.get(parent)?.pending.add(() => {
              const exit = child.fiber!.pollUnsafe()
              return exit !== undefined && (Exit.isFailure(exit) || exit.value._tag !== "Suspended")
            })
          }
        }
        return result as any
      }),
      // Untraced because interruption is coordinated from recursive execution.
      interrupt: Effect.fnUntraced(function*(_flow, executionId) {
        const state = executions.get(executionId)
        if (!state) return
        state.instance.interrupted = true
        // `execute` installs the state and synchronously starts `resume`
        // before it can return its execution id, so every publicly
        // observable execution has a round fiber to inspect.
        const exit = state.fiber!.pollUnsafe()
        if (exit === undefined) {
          // The round is LIVE. The interruption is delivered to the body
          // fiber rather than the round fiber: the round fiber then converts
          // it into the recorded cancellation — `Complete` with an interrupt
          // cause, after the body's finalizers ran — where interrupting the
          // round fiber itself would leave `poll` dying on a bare interrupt
          // exit. Delivery is a send, not an await: the contract is a
          // cancellation REQUEST, and a body pinned in an uninterruptible
          // region settles on its own time with the request already
          // recorded. A round fiber that has not started yet has no body
          // fiber; its body observes the flag and self-interrupts on start.
          if (state.bodyFiber !== undefined) {
            const bodyFiber = state.bodyFiber
            yield* Effect.withFiber((fiber) => Effect.sync(() => bodyFiber.interruptUnsafe(fiber.id)))
          }
          return
        }
        yield* resume(executionId)
      }),
      // Untraced because interruption is coordinated from recursive execution.
      interruptUnsafe: Effect.fnUntraced(function*(_flow, executionId) {
        const state = executions.get(executionId)
        if (!state) return
        state.instance.interrupted = true
        // `execute` installs the state and synchronously starts `resume`
        // before it can return its execution id. `resume` assigns this fiber
        // without yielding, so every publicly observable execution has one.
        // A suspended round has no live fiber to interrupt. Drive it once
        // with the flag set to record its terminal cancellation.
        if (state.fiber!.pollUnsafe()?._tag === "Success") {
          yield* resume(executionId)
        } else {
          yield* Fiber.interrupt(state.fiber!)
        }
      }),
      resume(_flow, executionId) {
        return resume(executionId)
      },
      // Untraced because action execution is a retry-loop hot path.
      actionExecute: Effect.fnUntraced(function*(options) {
        const action = options.action
        const instance = yield* FlowRuntime.FlowInstance
        const actionId = JSON.stringify([options.key, options.attempt])
        let state = actions.get(actionId)
        if (state) {
          const exit = state.exit
          if (exit && exit._tag === "Success" && exit.value._tag === "Suspended") {
            state.exit = undefined
          } else if (exit) {
            return yield* exit
          }
        } else {
          state = { exit: undefined }
          actions.set(actionId, state)
        }
        const actionInstance = makeInstance(instance.flow, instance.executionId)
        actionInstance.interrupted = instance.interrupted
        // DECIDED (2026-08-11, pending review): the waiting classification is
        // threaded through the dispatch's instance and back, because a driver
        // gives an action its own instance while `annotateWaiting` is
        // documented to reach the parked run. An implementation that declares
        // one — `Sleep` under `timer`, `WaitFor` under `event` with its wake
        // token — writes it here, so without the thread-back the driver would
        // park on the derived default and the declaration would be inert for
        // every action. It is seeded as well as copied back so a body that
        // annotated before dispatching keeps its own declaration, and so the
        // consumption `deferredResult` performs on a settled wait travels out
        // the same way (issue #42).
        const waitingBefore = instance.waiting
        actionInstance.waiting = waitingBefore
        return yield* action.executeEncoded.pipe(
          Flow.intoResult,
          Effect.provideService(FlowRuntime.FlowInstance, actionInstance),
          Effect.onExit((exit) => {
            // An interrupted dispatch has no recorded answer to replay.
            if (!Exit.isFailure(exit) || !Cause.hasInterruptsOnly(exit.cause)) {
              state.exit = exit
            }
            return Effect.void
          }),
          Effect.ensuring(Effect.sync(() => {
            if (instance.waiting === waitingBefore) instance.waiting = actionInstance.waiting
          }))
        )
      }),
      poll: (_flow, executionId) =>
        Effect.suspend(() => {
          const state = executions.get(executionId)
          if (!state) {
            // An unknown execution is a typed failure, not `Option.none`:
            // `none` is reserved for a known run that has not settled yet.
            return Effect.fail(
              new FlowRuntime.FlowExecutionNotFound({
                code: "execution_not_found",
                executionId
              })
            )
          }
          const exit = state.fiber?.pollUnsafe()
          if (!exit) {
            return Effect.succeedNone
          }
          return exit._tag === "Success"
            ? Effect.succeedSome(exit.value)
            : Effect.die(exit.cause)
        }),
      // Untraced because deferred polling is a flow scheduler hot path.
      deferredResult: Effect.fnUntraced(function*(deferred) {
        const instance = yield* FlowRuntime.FlowInstance
        const id = waitId(instance.executionId, deferred.name)
        const result = Option.fromNullishOr(deferredResults.get(id))
        if (Option.isNone(result)) {
          executions.get(instance.executionId)?.pending.add(() => deferredResults.has(id))
        }
        return result
      }),
      deferredDone: (options) =>
        Effect.suspend(() => {
          const id = waitId(options.executionId, options.deferredName)
          if (deferredResults.has(id)) return Effect.void
          deferredResults.set(id, options.exit)
          return resume(options.executionId)
        }),
      scheduleClock: (flow, options) =>
        engine.deferredDone(options.clock.deferred, {
          flowName: flow._tag,
          executionId: options.executionId,
          deferredName: options.clock.deferred.name,
          exit: Exit.void
        }).pipe(
          Effect.delay(options.clock.duration),
          FiberMap.run(clocks, waitId(options.executionId, options.clock.name), { onlyIfMissing: true }),
          Effect.asVoid
        )
    })

    return engine
  })
)
