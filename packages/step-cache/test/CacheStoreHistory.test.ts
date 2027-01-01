import { describe, expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import * as CacheStore from "../src/CacheStore.ts"
import * as CombinedCacheStore from "../src/CombinedCacheStore.ts"
import * as Migrations from "../src/Migrations.ts"
import * as TestCacheStore from "../src/test/TestCacheStore.ts"

// The model uses symbolic event identities. A and B share a run, A and C a
// sequence number. D is the remaining pair and never has a recording.
const fences = {
  A: { runId: "one", eventSeq: 0 },
  B: { runId: "one", eventSeq: Number.MAX_SAFE_INTEGER },
  C: { runId: "two", eventSeq: 0 },
  D: { runId: "two", eventSeq: Number.MAX_SAFE_INTEGER }
} as const

const versions = {
  a: { event: "A", result: 0, createdAtMs: 0 },
  revised: { event: "A", result: 1, createdAtMs: 1 },
  b: { event: "B", result: 0, createdAtMs: Number.MAX_SAFE_INTEGER },
  c: { event: "C", result: 1, createdAtMs: 3 }
} as const

type Version = keyof typeof versions

const entry = (keyDigest: string, version: Version): CacheStore.CacheEntry => {
  const { createdAtMs, event, result } = versions[version]
  const { eventSeq, runId } = fences[event]
  return { keyDigest, result, meta: { version }, createdAtMs, recordedRunId: runId, recordedEventSeq: eventSeq }
}

const commands = [
  ["put", "a"],
  ["put", "revised"],
  ["put", "b"],
  ["put", "c"],
  ["record", "revised"],
  ["record", "c"],
  ["evict", "A"],
  ["evict", "B"],
  ["evict", "C"],
  ["evict", "all"]
] as const

type Command = typeof commands[number]

function* histories(first: Command) {
  yield [first]
  for (const second of commands) {
    yield [first, second]
    for (const third of commands) yield [first, second, third]
  }
}

const checkHistory = (store: CacheStore.Service, history: ReadonlyArray<Command>) =>
  Effect.gen(function*() {
    const key = history.map((command) => command.join("-")).join("/")
    const writes: Array<Version> = []
    let head: Version | undefined
    for (const [op, arg] of history) {
      if (op === "evict") {
        const matches = head !== undefined && (arg === "all" || versions[head].event === arg)
        const options = arg === "all" ? undefined : { ifRecordedBy: fences[arg] }
        expect(yield* store.evict(key, options), key).toBe(matches)
        if (matches) head = undefined
      } else {
        // Even a put that lost the head can be the first write for its event.
        writes.push(arg)
        if (op === "record") {
          yield* store.record!(entry(key, arg))
        } else {
          const outcome = head === undefined
            ? "Inserted"
            : versions[head].result === versions[arg].result
            ? "ExistingSame"
            : "Conflict"
          expect(yield* store.put(entry(key, arg)), key).toEqual({ _tag: outcome })
          head ??= arg
        }
      }
    }

    const expected = (version: Version | undefined) =>
      version === undefined ? Option.none() : Option.some(entry(key, version))
    expect(yield* store.get(key), key).toEqual(expected(head))
    for (const [event, recordedBy] of Object.entries(fences)) {
      const first = writes.find((version) => versions[version].event === event)
      expect(yield* store.get(key, { recordedBy }), `${key} replay ${event}`).toEqual(expected(first ?? head))
    }
  })

const freshTier = Effect.map(
  Layer.build(Layer.fresh(TestCacheStore.layer)),
  (context) => Context.get(context, CacheStore.CacheStore)
)

describe("cache head and replay history", () => {
  // Each nonempty prefix gets its own digest, so we check every intermediate
  // state without resetting the append-only ledger between histories.
  for (const first of commands) {
    it.effect(`matches all 1–3 command histories starting with ${first.join(" ")}`, () =>
      Effect.gen(function*() {
        const store = yield* CacheStore.CacheStore
        let checked = 0
        for (const history of histories(first)) {
          yield* checkHistory(store, history)
          checked++
        }
        expect(checked).toBe(1 + 10 + 100)
      }).pipe(Effect.provide(TestCacheStore.layer)))
  }

  it.effect("fails on a malformed exact recording and decodes only the row selected for replay", () =>
    Effect.gen(function*() {
      const store = yield* CacheStore.CacheStore
      const sql = yield* SqlClient.SqlClient
      const key = "damaged"
      const a = entry(key, "a")
      expect(yield* store.put(a)).toEqual({ _tag: "Inserted" })
      expect(yield* store.put(entry(key, "c"))).toEqual({ _tag: "Conflict" })

      // An unreadable recording must not silently replay the healthy head.
      yield* sql`PRAGMA ignore_check_constraints = ON`
      yield* sql`UPDATE flows_step_cache_recorded SET result_json = 'invalid'
        WHERE key_digest = ${key} AND recorded_run_id = ${fences.C.runId}`
      yield* sql`PRAGMA ignore_check_constraints = OFF`
      const exact = yield* Effect.flip(store.get(key, { recordedBy: fences.C }))
      expect(exact.code).toBe("decode_failed")
      expect(yield* store.get(key, { recordedBy: fences.D })).toEqual(Option.some(a))

      // Conversely, a damaged head cannot invalidate A's healthy recording.
      yield* sql`PRAGMA ignore_check_constraints = ON`
      yield* sql`UPDATE flows_step_cache SET meta_json = 'invalid' WHERE key_digest = ${key}`
      yield* sql`PRAGMA ignore_check_constraints = OFF`
      const fallback = yield* Effect.flip(store.get(key, { recordedBy: fences.D }))
      expect(fallback.code).toBe("decode_failed")
      expect(yield* store.get(key, { recordedBy: fences.A })).toEqual(Option.some(a))
    }).pipe(
      Effect.provide(CacheStore.layer),
      Effect.provide(Migrations.layer),
      Effect.provide(TestDatabase.layer)
    ))

  it.effect("preserves deferred and conflicting recordings across fenced eviction and remote refill", () =>
    Effect.gen(function*() {
      const local = yield* freshTier
      const remote = yield* freshTier
      const combined = CombinedCacheStore.make({ local, remote, publication: "deferred" })
      const key = "refill"
      const a = entry(key, "a")
      const b = entry(key, "b")
      const c = entry(key, "c")
      expect(yield* remote.put(b)).toEqual({ _tag: "Inserted" })
      expect(yield* remote.put(c)).toEqual({ _tag: "Conflict" })
      expect(yield* combined.put(a)).toEqual({ _tag: "Inserted" })
      expect(yield* remote.get(key, { recordedBy: fences.A })).toEqual(Option.some(b))

      expect(yield* combined.evict(key, { ifRecordedBy: fences.B })).toBe(false)
      expect(yield* combined.evict(key, { ifRecordedBy: fences.A })).toBe(true)
      // C lost the remote head. Its exact replay must remain ledger-only.
      expect(yield* combined.get(key, { recordedBy: fences.C })).toEqual(Option.some(c))
      expect(yield* local.get(key)).toEqual(Option.none())
      // D shares only B's sequence number. This fallback must refill the head.
      expect(yield* combined.get(key, { recordedBy: fences.D })).toEqual(Option.some(b))
      expect(yield* combined.evict(key, { ifRecordedBy: fences.A })).toBe(false)
      expect(yield* local.get(key)).toEqual(Option.some(b))
      expect(yield* local.get(key, { recordedBy: fences.A })).toEqual(Option.some(a))
      expect(yield* local.get(key, { recordedBy: fences.C })).toEqual(Option.some(c))
    }).pipe(Effect.scoped))
})
