import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import * as TestTriggers from "../src/test/TestTriggers.ts"
import type { Trigger } from "../src/Trigger.ts"
import { TriggerStore } from "../src/TriggerStore.ts"

const trigger: Trigger = {
  id: "ticks",
  flowId: "flow",
  input: {},
  cron: "* * * * *",
  overlap: "skip",
  catchUp: "all",
  maxCatchUp: 3,
  enabled: true
}

// Every four-arrival history, including retries and out-of-order delivery.
const times = [-60_000, 0, 60_000]
const histories = times.flatMap((a) =>
  times.flatMap((b) => times.flatMap((c) => times.map((d) => [a, b, c, d])))
)

const runHistory = (history: ReadonlyArray<number>, overlap: Trigger["overlap"]) =>
  Effect.gen(function*() {
    const store = yield* TriggerStore
    yield* store.register({ ...trigger, overlap })
    const actions: Array<string> = []
    for (const occurrence of history) {
      const fire = { triggerId: trigger.id, occurrence }
      const claim = yield* store.claimFire({ ...fire, overlap })
      actions.push(claim.claimed ? claim.action : "duplicate")
      if (!claim.claimed) continue
      if (claim.action === "fire" || claim.action === "supersede") {
        yield* store.recordResult({ ...fire, outcome: "launched", runId: `run:${occurrence}` })
      } else {
        yield* store.recordResult({ ...fire, outcome: claim.action === "buffer" ? "buffered" : "skipped" })
      }
    }
    return {
      actions,
      active: Option.getOrUndefined(yield* store.activeRun(trigger.id)),
      last: Option.getOrThrow(yield* store.get(trigger.id)).lastFiredAt,
      pending: Option.getOrUndefined(yield* store.takePending(trigger.id)),
      drained: Option.isNone(yield* store.takePending(trigger.id))
    }
  })

describe("TestTriggers", () => {
  for (const overlap of ["skip", "buffer-one", "supersede"] as const) {
    it(`deduplicates claims and retains the right run and buffer under ${overlap}`, async () => {
      for (const history of histories) {
        const observed = await Effect.runPromise(runHistory(history, overlap).pipe(Effect.provide(TestTriggers.layer)))
        // Derive the final state from first appearances, without replaying store transitions.
        const unique = [...new Set(history)]
        const buffered = overlap === "buffer-one" ? unique.slice(1) : []
        const actions = history.map((time, index) => {
          if (history.indexOf(time) !== index) return "duplicate"
          if (index === 0) return "fire"
          return overlap === "buffer-one" ? "buffer" : overlap
        })
        expect(observed, JSON.stringify(history)).toEqual({
          actions,
          active: `run:${overlap === "supersede" ? unique.at(-1) : unique[0]}`,
          last: Math.max(...history),
          pending: buffered.length === 0 ? undefined : Math.max(...buffered),
          drained: true
        })
      }
    })
  }

  it("keeps a newer buffered tick when an earlier resume puts its tick back", async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const store = yield* TriggerStore
        const overlap = "buffer-one"
        const triggerId = trigger.id
        yield* store.register({ ...trigger, overlap })
        yield* store.setPending({ triggerId, occurrence: 0 })
        const earlier = Option.getOrThrow(yield* store.takePending(triggerId))

        // Another worker starts a run and buffers a newer tick before the restore.
        const running = { triggerId, occurrence: 60_000 }
        const newer = { triggerId, occurrence: 120_000, overlap } as const
        yield* store.claimFire({ ...running, overlap })
        yield* store.recordResult({ ...running, outcome: "launched", runId: "live" })
        expect(yield* store.claimFire(newer)).toMatchObject({ claimed: true, action: "buffer" })
        yield* store.setPending({ triggerId, occurrence: earlier })
        yield* store.clearActive(triggerId, "live")
        expect(yield* store.takePending(triggerId)).toEqual(Option.some(newer.occurrence))
        expect(yield* store.claimFire(newer)).toEqual({ claimed: false })
        const resumed = yield* store.claimFire({ ...newer, resumeBuffered: true })
        expect(resumed).toMatchObject({ claimed: true, action: "fire" })
      }).pipe(Effect.provide(TestTriggers.layer))
    )
  })

  it("preserves claims and progress per trigger when one of two matching schedules is disabled", async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const store = yield* TriggerStore
        const other = { ...trigger, id: "other" }
        for (const declaration of [trigger, other]) {
          const { id } = yield* store.register(declaration)
          const fire = { triggerId: id, occurrence: 0 }
          const claim = yield* store.claimFire({ ...fire, overlap: trigger.overlap })
          expect(claim).toMatchObject({ claimed: true, action: "fire" })
          yield* store.recordResult({ ...fire, outcome: "launched", runId: `run:${id}` })
        }

        const disabled = yield* store.register({ ...trigger, enabled: false })
        expect(disabled).toMatchObject({ revision: 2, lastFiredAt: 0, enabled: false })
        expect(yield* store.due(60_000)).toEqual([{ ...other, revision: 1, lastFiredAt: 0 }])
        yield* store.clearActive(trigger.id, `run:${trigger.id}`)
        expect(yield* store.activeRun(other.id)).toEqual(Option.some(`run:${other.id}`))
        const restored = yield* store.register(trigger)
        expect(restored).toMatchObject({ revision: 3, lastFiredAt: 0, enabled: true })
        const retry = yield* store.claimFire({ triggerId: trigger.id, occurrence: 0, overlap: trigger.overlap })
        expect(retry).toEqual({ claimed: false })
      }).pipe(Effect.provide(TestTriggers.layer))
    )
  })

  it("protects the superseding reservation and its launched run from stale cleanup", async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const store = yield* TriggerStore
        const overlap = "supersede"
        yield* store.register({ ...trigger, overlap })
        const first = { triggerId: trigger.id, occurrence: 0 }
        const next = { triggerId: trigger.id, occurrence: 60_000 }
        yield* store.claimFire({ ...first, overlap })
        yield* store.recordResult({ ...first, outcome: "launched", runId: "old" })
        const claim = yield* store.claimFire({ ...next, overlap })
        expect(claim).toMatchObject({ claimed: true, action: "supersede", activeRunId: "old" })
        const reservation = Option.getOrThrow(yield* store.activeRun(trigger.id))
        expect(claim).toMatchObject({ reservationId: reservation })
        yield* store.recordResult({ ...first, outcome: "superseded", runId: "old" })
        expect(yield* store.activeRun(trigger.id)).toEqual(Option.some(reservation))

        yield* store.recordResult({ ...next, outcome: "launched", runId: "new" })
        yield* store.clearActive(trigger.id, reservation)
        yield* store.recordResult({ ...first, outcome: "completed", runId: "old" })
        expect(yield* store.activeRun(trigger.id)).toEqual(Option.some("new"))
        yield* store.clearActive(trigger.id, "new")
        expect(yield* store.activeRun(trigger.id)).toEqual(Option.none())
      }).pipe(Effect.provide(TestTriggers.layer))
    )
  })
})
