import { describe, expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import * as Migrations from "@smthrs/engine-store/Migrations"
import { Cause, Effect, Exit } from "effect"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import * as Memory from "../src/MemoryTimeTravelStore.ts"
import * as Store from "../src/SqlTimeTravelStore.ts"

const frame = { lineageId: "main", seq: 0 }
const owner = { hostId: "host", pid: 1, nonce: "fixture" }
const fixture = Effect.gen(function*() {
  yield* Migrations.run
  const sql = yield* SqlClient.SqlClient
  const store = yield* Store.make
  for (const id of ["parent", "child"]) {
    yield* sql`INSERT INTO flows_runs (run_id, status, created_at_ms, state_json)
      VALUES (${id}, 'suspended', 0, '{"version":1,"flowName":"Sample","payload":{}}')`
  }
  const own = (id: string) =>
    sql`UPDATE flows_runs SET status='running', owner_host_id='host', owner_pid=1,
      owner_nonce='fixture', heartbeat_at_ms=0 WHERE run_id=${id}`
  const append = (id: string, seq: number, eventId: string, type = "test", payload: unknown = {}, lineageId = "main") =>
    sql`INSERT INTO flows_journal_events
      (run_id, seq, event_id, source_id, source_seq, emitted_at_ms, event_type, payload_json, meta_json)
      VALUES (${id}, ${seq}, ${eventId}, 'fixture', ${seq}, 0, ${type}, ${JSON.stringify(payload)},
        ${JSON.stringify({ lineageId })})`
  const spawn = (attached: boolean) =>
    append("parent", 1, "spawn", "flows.time-travel.effect-boundary", {
      version: 1,
      effect: {
        id: "spawn",
        runId: "parent",
        lineageId: "main",
        kind: "flows/engine-store/child-spawn",
        tier: "irreversible",
        status: "succeeded",
        output: { childRunId: "child", attached }
      }
    })
  return { store, sql, own, append, spawn }
})

describe("SQL history isolation", () => {
  it.effect("does not reparent the original child when a spawn enters a fork prefix", () =>
    Effect.gen(function*() {
      const { store, sql, own, append, spawn } = yield* fixture
      yield* spawn(true)
      yield* append("child", 0, "child-event")
      const fork = yield* store.createFork("parent", { ...frame, seq: 1 })
      const nested = yield* store.createFork(fork.runId, { ...frame, seq: 1 })
      yield* own(nested.runId)
      const result = yield* store.archiveAndTruncate(nested.runId, frame, [], owner)
      expect(result.archived).toBe(2)
      expect(yield* sql`SELECT event_id FROM flows_journal_events WHERE run_id='child'`)
        .toEqual([{ event_id: "child-event" }])
      expect((yield* store.descendants("parent", frame)).attached.map((edge) => edge.childRunId)).toEqual(["child"])
      expect((yield* store.descendants(fork.runId, frame)).attached).toEqual([])
    }).pipe(Effect.provide(TestDatabase.layer)))

  it.effect("walks through a fork and a journal spawn to a live ancestor", () =>
    Effect.gen(function*() {
      const { store, own, spawn } = yield* fixture
      yield* spawn(false)
      const fork = yield* store.createFork("child", frame)
      yield* own("parent")
      expect(yield* Effect.flip(store.createFork(fork.runId, frame))).toMatchObject({ code: "live_parent" })
    }).pipe(Effect.provide(TestDatabase.layer)))

  it.effect("copies only attempt evidence visible at the fork frame", () =>
    Effect.gen(function*() {
      const { store, sql, append } = yield* fixture
      const ref = { stepKeyDigest: "step", attempt: 1 }
      yield* append("parent", 1, "start", "flows.engine.attempt-started", { ...ref, tier: "compensable" })
      yield* append("parent", 2, "other", "flows.engine.attempt-finished", { ...ref, state: "failed" }, "other")
      yield* append("parent", 3, "pointer", "flows.engine.snapshot-identified", { ...ref, snapshotId: "preimage" })
      yield* append("parent", 4, "end", "flows.engine.attempt-finished", { ...ref, state: "failed" })
      yield* sql`INSERT INTO flows_attempts
        (run_id,step_key_digest,attempt,state,started_at_ms,finished_at_ms,heartbeat_at_ms,checkpoint_json,
         error_json,outcome_json,meta_json)
        VALUES ('parent','step',1,'failed',10,30,29,'{}','{"future":1}','{}','{"tier":"compensable","hardViolation":true}')`
      const read = (id: string) =>
        sql`SELECT state,started_at_ms,finished_at_ms,heartbeat_at_ms,checkpoint_json,
        error_json,outcome_json,meta_json FROM flows_attempts WHERE run_id=${id}`
      const original = yield* read("parent")
      const before = yield* store.createFork("parent", { ...frame, seq: 2 })
      const anchored = yield* store.createFork("parent", { ...frame, seq: 3 })
      const after = yield* store.createFork("parent", { ...frame, seq: 4 })
      const running = {
        state: "running",
        started_at_ms: 10,
        finished_at_ms: null,
        heartbeat_at_ms: null,
        checkpoint_json: null,
        error_json: null,
        outcome_json: null,
        meta_json: JSON.stringify({ tier: "compensable" })
      }
      expect(yield* read(before.runId)).toEqual([running])
      expect(yield* read(anchored.runId)).toEqual([{
        ...running,
        meta_json: JSON.stringify({ tier: "compensable", snapshotId: "preimage" })
      }])
      expect(yield* read(after.runId)).toEqual(original)
      expect(yield* read("parent")).toEqual(original)
    }).pipe(Effect.provide(TestDatabase.layer)))

  it.effect("retains a finished result through a nested fork", () =>
    Effect.gen(function*() {
      const { store, sql, append } = yield* fixture
      const ref = { stepKeyDigest: "sealed-step", attempt: 0 }
      yield* append("parent", 2, "start", "flows.engine.attempt-started", { ...ref, tier: "sealed" })
      yield* append("parent", 3, "finish", "flows.engine.attempt-finished", { ...ref, state: "succeeded" })
      yield* sql`INSERT INTO flows_attempts
        (run_id, step_key_digest, attempt, state, started_at_ms, finished_at_ms, outcome_json, meta_json)
        VALUES ('parent', 'sealed-step', 0, 'succeeded', 0, 1, '{"value":"cached"}', '{}')`
      const child = yield* store.createFork("parent", { ...frame, seq: 3 })
      const nested = yield* store.createFork(child.runId, { ...frame, seq: 4 })
      const rows = yield* sql`SELECT state, outcome_json FROM flows_attempts WHERE run_id = ${nested.runId}`
      expect(rows).toEqual([{ state: "succeeded", outcome_json: JSON.stringify({ value: "cached" }) }])
    }).pipe(Effect.provide(TestDatabase.layer)))

  for (const target of ["parent", "child"]) {
    it.effect(`rolls back a repeated archive collision on the ${target}`, () =>
      Effect.gen(function*() {
        const { store, sql, own, append, spawn } = yield* fixture
        yield* own("parent")
        yield* append(target, 2, "original")
        if (target === "child") yield* spawn(true)
        yield* store.archiveAndTruncate("parent", frame, [], owner)
        if (target === "child") {
          yield* sql`INSERT INTO flows_time_travel_edges VALUES ('parent',2,'child','child',1)`
          yield* append("parent", 3, "later")
        }
        yield* append(target, 2, "replacement")
        const live = sql`SELECT event_id FROM flows_journal_events ORDER BY event_id`
        const archived = sql`SELECT event_id FROM flows_time_travel_archive ORDER BY event_id`
        const before = { live: yield* live, archived: yield* archived }
        const failure = yield* Effect.flip(store.archiveAndTruncate("parent", frame, [
          { id: "receipt", auditId: "audit", effectId: "effect", receipt: {} }
        ], owner))
        expect(failure.code).toBe("unknown")
        expect({ live: yield* live, archived: yield* archived }).toEqual(before)
        expect(yield* sql`SELECT id FROM flows_time_travel_receipts`).toEqual([])
      }).pipe(Effect.provide(TestDatabase.layer)))
  }

  it.effect("retains a migration failure when the engine schema is absent", () =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(Store.make)
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(Error)
    }).pipe(Effect.provide(TestDatabase.layer)))

  for (const backend of ["SQL", "memory"]) {
    it.effect(`retires only truncated anchors in ${backend}`, () =>
      Effect.gen(function*() {
        const { store: sqlStore, own, spawn } = yield* fixture
        const store = backend === "SQL" ? sqlStore : Memory.make({
          edges: [
            { parentRunId: "parent", parentSeq: 1, childRunId: "child", kind: "child", attached: true }
          ]
        })
        yield* own("parent")
        yield* spawn(true)
        for (const runId of ["parent", "child", "other"]) {
          for (const seq of [0, 1]) {
            yield* store.recordSnapshot({ runId, frame: { ...frame, seq }, changeId: `anchor-${seq}` })
          }
        }
        yield* store.archiveAndTruncate("parent", frame, [], owner)
        const latest = (id: string) => store.snapshotAt(id, { ...frame, seq: 1 })
        expect((yield* latest("parent"))?.changeId).toBe("anchor-0")
        expect(yield* latest("child")).toBeUndefined()
        expect((yield* latest("other"))?.changeId).toBe("anchor-1")
      }).pipe(Effect.provide(TestDatabase.layer)))
  }
})
