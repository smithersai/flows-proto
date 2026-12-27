/**
 * Pins the WAL side of the atomicity seam: `Journal.transact` runs its body
 * and the lifecycle entries describing it in ONE write transaction, and
 * publishes those entries only once that transaction has committed. The
 * cross-package half — a `@smthrs/run-store` state write committing or rolling
 * back with its entry — lives in `@smthrs/engine-store`, which composes both.
 *
 * Prior art: `reference/temporal/service/history/workflow/transaction_impl.go`
 * submits the mutable-state mutation and its event batches as one persistence
 * request.
 */
import { describe, expect, it } from "@effect/vitest"
import { DurableWriter } from "@smthrs/database/DurableWriter"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Deferred, Effect, Fiber, Layer, PubSub } from "effect"
import type * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import { Journal, JournalError, makeNoop } from "../src/Journal.ts"
import { Input, type RunId, type SourceId, type SourceSeq } from "../src/JournalEvent.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlJournal from "../src/SqlJournal.ts"

const runId = (value: string): RunId => value as RunId
const sourceId = (value: string): SourceId => value as SourceId

const effect = <E>(name: string, body: () => Effect.Effect<void, E>) =>
  it.effect(name, () => body().pipe(Effect.provide(TestClock.layer())))

const input = (
  run: RunId,
  source: SourceId,
  eventType: string,
  payload: unknown
): Input =>
  new Input({
    runId: run,
    sourceId: source,
    sourceSeq: 0 as SourceSeq,
    eventType,
    payload
  }, { disableChecks: true })

const allocatedInput = (
  run: RunId,
  source: SourceId,
  eventType: string,
  payload: unknown
): Input =>
  new Input({
    runId: run,
    sourceId: source,
    eventType,
    payload
  })

const migratedDatabase = Layer.provideMerge(Migrations.layer, TestDatabase.layer)

const stack = SqlJournal.layer({ capacity: 8, overflow: "reject" }).pipe(
  Layer.provideMerge(migratedDatabase)
)

const withStack = <A, E>(
  body: Effect.Effect<A, E, Journal | DurableWriter | SqlClient.SqlClient | Scope.Scope>
) => Effect.scoped(body.pipe(Effect.provide(stack)))

const rowsOf = (sql: SqlClient.SqlClient, run: RunId) =>
  sql<{ readonly seq: number; readonly source_seq: number; readonly event_type: string }>`
    SELECT seq, source_seq, event_type FROM flows_journal_events WHERE run_id = ${run} ORDER BY seq ASC
  `

class Rejected extends Error {
  override readonly name = "Rejected"
}

describe("Journal.transact", () => {
  effect("rolls a committed entry back with the transaction that wrote it", () =>
    withStack(Effect.gen(function*() {
      const journal = yield* Journal
      const sql = yield* Effect.service(SqlClient.SqlClient)
      const run = runId("atomic-rollback")

      const exit = yield* journal.transact(Effect.gen(function*() {
        yield* journal.emitDurableUnfenced(
          input(run, sourceId("driver"), "flows.engine.run-decision", { decision: "created" })
        )
        return yield* Effect.fail(new Rejected("rejected after the WAL append"))
      })).pipe(Effect.exit)

      expect(exit._tag).toBe("Failure")
      expect(yield* rowsOf(sql, run)).toHaveLength(0)
    })))

  effect("leaves a rolled-back producer identity re-emittable", () =>
    withStack(Effect.gen(function*() {
      const journal = yield* Journal
      const sql = yield* Effect.service(SqlClient.SqlClient)
      const run = runId("atomic-reemit")
      const record = () => input(run, sourceId("driver"), "flows.engine.attempt-finished", { state: "succeeded" })

      yield* journal.transact(
        journal.emitDurableUnfenced(record()).pipe(
          Effect.andThen(Effect.fail(new Rejected("rolled back")))
        )
      ).pipe(Effect.exit)

      // The in-process source index must not vouch for the rolled-back write:
      // a retry has to reach SQL again, not collapse into a phantom Duplicate.
      const receipt = yield* journal.emitDurableUnfenced(record())
      const rows = yield* rowsOf(sql, run)
      expect(receipt._tag).toBe("Accepted")
      expect(rows.map((entry) => entry.seq)).toEqual([receipt.seq])
    })))

  effect(
    "publishes committed entries to subscribers only after the transaction commits",
    () =>
      withStack(Effect.gen(function*() {
        const journal = yield* Journal
        const run = runId("atomic-publish")
        const subscription = yield* journal.changes

        const pendingInside = yield* journal.transact(Effect.gen(function*() {
          yield* journal.emitDurableUnfenced(
            input(run, sourceId("driver"), "flows.engine.run-decision", { decision: "a" })
          )
          return yield* PubSub.remaining(subscription)
        }))

        expect(pendingInside).toBe(0)
        expect(yield* PubSub.remaining(subscription)).toBe(1)
      }))
  )

  effect("settles a nested transaction once, at the outermost commit", () =>
    withStack(Effect.gen(function*() {
      const journal = yield* Journal
      const sql = yield* Effect.service(SqlClient.SqlClient)
      const run = runId("atomic-nested")
      const subscription = yield* journal.changes

      const record = () => input(run, sourceId("driver"), "flows.engine.run-decision", { decision: "nested" })
      const append = () => journal.transact(journal.emitDurableUnfenced(record()))
      const exit = yield* journal.transact(Effect.gen(function*() {
        yield* append()
        return yield* Effect.fail(new Rejected("outer rejected after the inner append"))
      })).pipe(Effect.exit)

      // The inner transaction is a savepoint of the outer one, so the outer
      // rollback takes the inner append with it — and nothing was published.
      expect(exit._tag).toBe("Failure")
      expect(yield* PubSub.remaining(subscription)).toBe(0)
      expect(yield* rowsOf(sql, run)).toHaveLength(0)

      // The savepoint must not reserve the producer identity after rollback.
      const retry = yield* journal.transact(append())
      expect(retry._tag).toBe("Accepted")
      expect((yield* rowsOf(sql, run)).map((row) => row.seq)).toEqual([retry.seq])
      expect(yield* PubSub.remaining(subscription)).toBe(1)
      const duplicate = yield* journal.transact(append())
      expect(duplicate).toMatchObject({ _tag: "Duplicate", seq: retry.seq })
      expect(yield* PubSub.remaining(subscription)).toBe(1)
    })))

  for (const channel of ["emitDurableUnfenced", "emitLossy"] as const) {
    it.live(`allows a transaction to finish while a first-touch ${channel} waits on the connection`, () =>
      withStack(Effect.gen(function*() {
        const journal = yield* Journal
        const sql = yield* Effect.service(SqlClient.SqlClient)
        const run = runId("transaction-contention")
        const source = sourceId("producer")
        const opened = yield* Deferred.make<void>()
        const started = yield* Deferred.make<void>()
        // Start outside the transaction so the contender needs its own connection.
        const contender = yield* Effect.gen(function*() {
          yield* Deferred.await(opened)
          yield* Deferred.succeed(started, undefined)
          return yield* journal[channel](allocatedInput(run, source, "outside", {}))
        }).pipe(Effect.forkChild({ startImmediately: true }))
        const inside = yield* journal.transact(Effect.gen(function*() {
          yield* Deferred.succeed(opened, undefined)
          yield* Deferred.await(started)
          yield* Effect.yieldNow
          return yield* journal.emitDurableUnfenced(allocatedInput(run, source, "inside", {}))
        }))
        const outside = yield* Fiber.join(contender)
        yield* journal.flush
        expect(inside).toMatchObject({ _tag: "Accepted", seq: 0, sourceSeq: 0 })
        expect(outside).toMatchObject({ _tag: "Accepted", seq: 1, sourceSeq: 1 })
        expect((yield* rowsOf(sql, run)).map((row) => row.event_type)).toEqual(["inside", "outside"])
      })).pipe(Effect.timeout("3 seconds")))
  }

  effect(
    "discards notifications for a nested rollback caught by the outer transaction",
    () =>
      withStack(Effect.gen(function*() {
        const journal = yield* Journal
        const sql = yield* Effect.service(SqlClient.SqlClient)
        const run = runId("savepoint-rollback")
        const source = sourceId("driver")
        const subscription = yield* journal.changes
        yield* journal.transact(Effect.gen(function*() {
          yield* journal.emitDurableUnfenced(allocatedInput(run, source, "first", {}))
          yield* journal.transact(Effect.gen(function*() {
            yield* journal.emitDurableUnfenced(allocatedInput(run, source, "rolled-back", {}))
            return yield* Effect.fail(new Rejected("nested failure"))
          })).pipe(Effect.flip)
          yield* journal.emitDurableUnfenced(allocatedInput(run, source, "last", {}))
        }))
        expect((yield* rowsOf(sql, run)).map((row) => row.event_type)).toEqual(["first", "last"])
        expect(yield* PubSub.remaining(subscription)).toBe(2)
      }))
  )

  effect("counts one committed batch per run toward automatic compaction", () => {
    const captures: Array<string> = []
    const compacting = SqlJournal.layer({
      capacity: 8,
      overflow: "reject",
      compaction: {
        entryThreshold: 5,
        capture: (run) =>
          Effect.sync(() => {
            captures.push(run)
            return {}
          })
      }
    }).pipe(Layer.provide(migratedDatabase))
    return Effect.gen(function*() {
      const journal = yield* Journal
      const run = runId("first-batch")
      const emit = (id: RunId) => journal.emitDurableUnfenced(allocatedInput(id, sourceId("driver"), "entry", {}))
      yield* journal.transact(Effect.gen(function*() {
        yield* emit(run)
        yield* emit(runId("other-run"))
        yield* emit(run)
        yield* emit(run)
      }))
      expect(captures).toEqual([])
      expect((yield* journal.entries({ runId: run, limit: 10 })).entries).toHaveLength(3)
      yield* emit(run)
      expect(captures).toEqual([])
      yield* emit(run)
      expect(captures).toEqual([run])
    }).pipe(Effect.provide(compacting), Effect.scoped)
  })

  effect("reports a storage failure as a journal error", () =>
    withStack(Effect.gen(function*() {
      const journal = yield* Journal
      const sql = yield* Effect.service(SqlClient.SqlClient)
      const failure = yield* journal.transact(
        sql`SELECT 1 FROM flows_no_such_table`
      ).pipe(Effect.flip)
      expect(failure).toBeInstanceOf(JournalError)
      expect((failure as JournalError).code).toBe("sink_failed")
    })))

  effect("the closed stub runs the effect directly", () =>
    Effect.gen(function*() {
      const closed = makeNoop()
      expect(yield* closed.transact(Effect.succeed(7))).toBe(7)
    }))
})

describe("Journal.emitLossy against an open transaction", () => {
  effect(
    "does not collide with a seq a still-open transact already allocated (B6)",
    () =>
      withStack(Effect.gen(function*() {
        const journal = yield* Journal
        const sql = yield* Effect.service(SqlClient.SqlClient)
        const run = runId("lossy-vs-open-transact")

        yield* journal.emitDurableUnfenced(input(run, sourceId("durable-a"), "first", { value: 0 }))

        // The lossy emit allocates its seq from `state.sequences` alone, while
        // the durable emit inside the open transact has already consumed that
        // value and parks `rememberCommitted` until the outermost COMMIT.
        yield* journal.transact(Effect.gen(function*() {
          yield* journal.emitDurableUnfenced(input(run, sourceId("durable-b"), "second", { value: 1 }))
          yield* journal.emitLossy(input(run, sourceId("telemetry"), "lossy", { value: 2 }))
        }))
        yield* journal.flush

        const rows = yield* rowsOf(sql, run)
        expect(rows.map((row) => row.event_type)).toEqual(["first", "second", "lossy"])
        expect(rows.map((row) => row.seq)).toEqual([0, 1, 2])
      }))
  )

  effect(
    "reserves a durable producer sequence before an open transaction commits",
    () =>
      withStack(Effect.gen(function*() {
        const journal = yield* Journal
        const sql = yield* Effect.service(SqlClient.SqlClient)
        const run = runId("lossy-source-vs-open-transact")
        const source = sourceId("shared-producer")
        const release = yield* Deferred.make<void>()
        const ready = yield* Deferred.make<void>()
        const lossy = yield* Effect.gen(function*() {
          yield* Deferred.succeed(ready, undefined)
          yield* Deferred.await(release)
          return yield* journal.emitLossy(allocatedInput(run, source, "lossy", { value: 2 }))
        }).pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(ready)
        yield* journal.transact(Effect.gen(function*() {
          yield* journal.emitDurableUnfenced(allocatedInput(run, source, "durable", { value: 1 }))
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(lossy)
        }))
        yield* journal.flush

        const rows = yield* rowsOf(sql, run)
        expect(rows.map((row) => row.event_type)).toEqual(["durable", "lossy"])
        expect(rows.map((row) => row.seq)).toEqual([0, 1])
        expect(rows.map((row) => row.source_seq)).toEqual([0, 1])
      }))
  )
})
