/**
 * The journal owns exactly one table family. The composed whole-schema
 * assertion — every table every storage package contributes — lives with the
 * composition, in `@smthrs/engine-store`.
 */
import { describe, expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import * as Effect from "effect/Effect"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import * as Migrations from "../src/Migrations.ts"

interface SqliteMasterRow {
  readonly name: string
  readonly type: "index" | "table"
  readonly sql: string | null
}

const migrated = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(Migrations.layer), Effect.provide(TestDatabase.layer))

describe("journal migrations", () => {
  it.effect("migrates a fresh database and reruns idempotently", () =>
    Effect.gen(function*() {
      yield* migrated(Effect.gen(function*() {
        yield* Migrations.run
        const sql = yield* Effect.service(SqlClient.SqlClient)
        yield* sql`
          INSERT INTO flows_journal_events (
            run_id, seq, event_id, source_id, source_seq, emitted_at_ms, event_type, payload_json, meta_json
          ) VALUES ('run', 0, 'first', 'source', 0, 7, 'test', '{"value":1}', 'null')
        `
        const before = yield* sql`SELECT * FROM flows_journal_events WHERE event_id = 'first'`
        expect(before).toHaveLength(1)
        yield* Migrations.run
        expect(yield* sql`SELECT * FROM flows_journal_events WHERE event_id = 'first'`).toEqual(before)
      }))
    }))

  it.effect("creates the journal tables and nothing else", () =>
    Effect.gen(function*() {
      const master = yield* migrated(Effect.gen(function*() {
        const sql = yield* Effect.service(SqlClient.SqlClient)
        return yield* sql<SqliteMasterRow>`SELECT name, type, sql FROM sqlite_master WHERE name LIKE 'flows_%'`
      }))

      expect(master.filter((row) => row.type === "table").map((row) => row.name).sort()).toEqual([
        "flows_journal_checkpoints",
        "flows_journal_events",
        "flows_migrations"
      ])
      expect(master.some((row) => row.name === "flows_journal_events_event_type_idx" && row.type === "index")).toBe(
        true
      )
      const journalSql = master.find((row) => row.name === "flows_journal_events")?.sql ?? ""
      expect(journalSql).toContain("PRIMARY KEY (run_id, seq)")
      expect(journalSql).toContain("UNIQUE (run_id, source_id, source_seq)")
      const checkpointSql = master.find((row) => row.name === "flows_journal_checkpoints")?.sql ?? ""
      expect(checkpointSql).toContain("PRIMARY KEY (run_id, seq)")
      expect(checkpointSql).toContain("compacted_at_ms")
    }))

  it.effect("namespaces its migration identity by package", () =>
    Effect.gen(function*() {
      const applied = yield* (Migrations.run.pipe(Effect.provide(TestDatabase.layer)))
      expect(applied).toEqual([[1, "journal_initial"], [2, "journal_checkpoints"]])
    }))
})
