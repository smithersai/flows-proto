# @smthrs/journal

The journal records the events of a flow run for replay, inspection and sync.
It stores events and checkpoints through `@smthrs/database`.

Use `emitDurable(input, owner)` for lifecycle events. Wait for the write to
commit before exposing the result. Inside `transact`, wait for the enclosing
transaction to commit. Use `emitLossy` for telemetry that can be dropped if
the queue fills.

Run and attempt state live in [`@smthrs/run-store`](../run-store), sealed step
results in [`@smthrs/step-cache`](../step-cache), and the durable
deferred/clock tables in [`@smthrs/engine-store`](../engine-store) — see
[how the journal and stores divide responsibility](../../docs/concepts/journal.md).

The journal serves as a logical write-ahead log for domain events. SQLite
and PostgreSQL handle their own storage logs underneath it. A local commit
cannot make a remote effect atomic. External effects still need idempotency
keys, fencing tokens or compensation.

```sh
pnpm add @smthrs/journal
```

## Public API

The root exports these namespaces, also available from matching
`@smthrs/journal/*` subpaths.

| Namespace        | Public exports                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `JournalEvent`   | Branded schema/types `RunId`, `Seq`, `SourceId`, and `SourceSeq`; input/committed schemas `Input` and `Entry`; deterministic `makeEventId`.                                                                                                                              |
| `Journal`        | `Journal` / `Service` operations `emitLossy`, `emitDurable`, `emitDurableUnfenced`, `transact`, `stream`, `entries`, `changes`, `project`, `flush`, `checkpoint`, `latestCheckpoint`, and `compact`. Typed errors, receipts, read options, constructors and no-op layer. |
| `SqlJournal`     | `SqlJournalOptions` and database-backed `layer(options)` with explicit lossy and durable channels.                                                                                                                                                                       |
| `JournalMetrics` | Emission counters grouped by channel and receipt.                                                                                                                                                                                                                        |
| `Projection`     | Reproducible `Projection` model and identity constructor `make`.                                                                                                                                                                                                         |
| `Redaction`      | The payload redaction applied to journal entries before they are written.                                                                                                                                                                                                |
| `OwnerId`        | `OwnerId` — `hostId`, `pid`, `nonce` — the fencing token `emitDurable` accepts. Defined here because the journal is what it fences; `@smthrs/run-store`'s `Ownership` re-exports it alongside the arbitration built on it.                                               |
| `Migrations`     | `set` (the namespaced migration set for events and checkpoints), `run`, and prerequisite `layer`.                                                                                                                                                                        |

The root is written against the driver-neutral `@smthrs/database` contract
and bundles for the browser. The test doubles bind a Node SQLite database, so
they live under explicit subpaths:

| Import                             | Public exports                                                                                                                                                                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@smthrs/journal/test/TestJournal` | **Node only.** `TestJournalOptions` and `layer(options?)`, providing a migrated in-memory `Journal`. `@smthrs/run-store/test/TestRunStore` and `@smthrs/step-cache/test/TestCacheStore` provide theirs; `@smthrs/engine-store/test/TestStores` provides all four over ONE database. |
| `@smthrs/journal/test/Notifying`   | `Order`, `Hook`, `wrap`, and `layer` inject before/after notifications around Effect-valued service operations.                                                                                                                                                                     |

The journal migrations create `flows_journal_events` and `flows_journal_checkpoints`.
`Migrations.run` and `Migrations.layer` install it alone; an application that
also needs run, cache, or engine tables composes `Migrations.set` with the
other packages' sets through `@smthrs/database`'s `Migrations`, which is what
`@smthrs/engine-store/Migrations` already does.

## Append an event for an owned run

This Node.js example uses a fresh in-memory SQLite database. The journal and
run store share one SQL client and one durable writer. The transaction creates
a run, claims it and appends its first event with the same owner token.

With Node.js 22.19 or later, run `pnpm install` at the workspace root.
Save the example as
`packages/engine-store/journal-example.ts` and run
`node packages/engine-store/journal-example.ts` from the repository root.
That package already declares all four dependencies.

```ts
import { DurableWriter, Migrations as DatabaseMigrations } from "@smthrs/database"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { Journal, JournalEvent, Migrations, SqlJournal } from "@smthrs/journal"
import { Migrations as RunMigrations, RunStore } from "@smthrs/run-store"
import { Clock, Effect, Layer } from "effect"

const database = NodeDatabase.layer({ filename: ":memory:" })
const migrate = DatabaseMigrations.layer([Migrations.set, RunMigrations.set])
const storage = Layer.merge(migrate, DurableWriter.layer()).pipe(Layer.provideMerge(database))
const services = Layer.merge(RunStore.layer, SqlJournal.layer({ capacity: 1024, overflow: "reject" }))
  .pipe(Layer.provide(storage))

const program = Effect.gen(function*() {
  const journal = yield* Journal.Journal
  const runs = yield* RunStore.RunStore
  const runId = JournalEvent.RunId.make("run-1")
  const owner = { hostId: "local", pid: 1, nonce: "demo" }
  const now = yield* Clock.currentTimeMillis

  return yield* journal.transact(Effect.gen(function*() {
    yield* runs.create(runId, "{}")
    const pending = yield* runs.get(runId)
    const claim = yield* runs.claimAndOwn(runId, pending, owner, now)
    if (claim._tag !== "Activated") return yield* Effect.fail(new Error(claim._tag))

    const input = new JournalEvent.Input({
      runId,
      sourceId: JournalEvent.SourceId.make("engine"),
      eventType: "run.started",
      payload: { version: 1 }
    })
    return yield* journal.emitDurable(input, owner)
  }))
})

const receipt = await Effect.runPromise(program.pipe(Effect.provide(services)))
console.log(receipt._tag)
```

Expect `Accepted`. Use the fixed token only in this isolated example.
For a running engine, pass the actual owner recorded by the run store.
A `fence_lost` error means the append was refused. Stop writing under that
claim. Reserve `emitDurableUnfenced` for genuinely ownerless, first-writer-wins
admissions such as an external deferred completion.

## Replay and transactions

`Seq` is canonical per-run replay order; `SourceSeq` identifies producer
retries. Rejected and dropped admissions may consume either sequence, so gaps
are valid.

Lossy events receive their sequence before commit. A reader that advances its
cursor past a later durable entry can miss an earlier lossy entry still in the
queue. Use the durable channel for events that followers must receive.

If a lossy write fails or is interrupted, `flush` reports the loss and the
writer continues with the next batch. Closing the journal waits for all
remaining batches to finish. Interrupting automatic compaction after a
write commits leaves the committed events intact.

Compaction removes the rows used to recognize retries. Retrying an event below
the compaction floor can append it again. Coordinate compaction with producers
that may retry older events.

`@smthrs/run-store`'s `RunStore` and `AttemptStore` (with `DurableEngineState`
in `@smthrs/engine-store`) hold the executable authoritative state today; it is
not derived from journal entries. `transact` is what keeps the two halves
consistent across the package boundary: it runs a state projection and the
`emitDurable` calls describing it in ONE write transaction — the stores write
through the same `DurableWriter`, so their writes join it as savepoints — and
defers publication until that transaction commits. Either a transition and its
lifecycle entry are both durable, or neither is. See
[implementation status](../../docs/architecture/implementation-status.md).

One coupling outlives the split at the SQL level: a fenced `emitDurable` gates
its insert on a `flows_runs` row still naming the given owner, so the journal
reads a table `@smthrs/run-store` owns. `test/JournalFence.test.ts` pins that
contract here against a fixture of the columns the fence reads;
`@smthrs/engine-store` pins it against the real migrated schema.

To check the ownership rules in the workspace, run
`pnpm --dir packages/journal exec vitest run`. The suite includes tests for
claims that change before an append and writes that roll back.

See the [journal reference](../../docs/reference/journal.md) and
[journal concepts](../../docs/concepts/journal.md).
