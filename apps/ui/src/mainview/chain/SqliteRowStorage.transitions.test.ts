import type { StandardSchemaV1 } from "@standard-schema/spec"
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { APP_SCHEMA_VERSION } from "./SchemaVersion"
import { openSqliteRowStorage, ROW_TABLE_NAME, type SqliteRowDatabase, type SqliteRowStorage } from "./SqliteRowStorage"

const textSchema: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => (typeof value === "string" ? { value } : { issues: [{ message: "Expected text" }] })
  }
}

const collections = ["notes", "widgets"]
const options = {
  collections: collections.map((id) => ({ id, schema: textSchema })),
  schemaVersion: APP_SCHEMA_VERSION
}

const database = () => {
  const sqlite = new Database(":memory:")
  const host: SqliteRowDatabase = {
    execute: async <TRow>(sql: string, params: ReadonlyArray<unknown> = []) =>
      sqlite.query(sql).all(...(params as [])) as ReadonlyArray<TRow>
  }
  const rows = () =>
    sqlite
      .query(`SELECT collection_id, row_key, version_key, value FROM ${ROW_TABLE_NAME} ORDER BY collection_id, row_key`)
      .all()
  const writes = () => sqlite.query<{ count: number }, []>("SELECT total_changes() AS count").get()!.count
  return { sqlite, host, rows, writes }
}

// A snapshot specifies the entire table, independent of the adapter's incremental diff.
// Both collections deliberately reuse the same row keys and version keys.
const slots = collections.flatMap((id) => ["s:a", "s:b"].map((key) => ({ id, key })))
const snapshot = (versions: ReadonlyArray<number>) => {
  const cells = slots.flatMap(({ id, key }, index) => {
    const version = versions[index]!
    return version === 0 ? [] : [{ id, key, versionKey: `v${version}`, data: `${id}/${key}/${version}` }]
  })
  const rows = cells.map(({ id, key, versionKey, data }) => ({
    collection_id: id,
    row_key: key,
    version_key: versionKey,
    value: JSON.stringify(data)
  }))
  const payloads = collections.map((id) => {
    const entries = cells
      .filter((cell) => cell.id === id)
      .map(({ key, versionKey, data }) => [key, { versionKey, data }])
    return { key: `smithers-mvp.${id}`, value: JSON.stringify(Object.fromEntries(entries)) }
  })
  const apply = (store: SqliteRowStorage) => {
    store.beginBatch()
    for (const { key, value } of payloads) store.storage.setItem(key, value)
    store.commitBatch()
  }
  return { versions, rows, payloads, apply }
}

describe("SQLite collection transitions", () => {
  test("every pair of snapshots leaves exactly the target rows and writes only the changed slots", async () => {
    // Two collections × two keys, each absent, v1 or v2: 3^4 states and 81^2 ordered pairs.
    const versions = [0, 1, 2]
    const pairs = versions.flatMap((a) => versions.map((b) => [a, b]))
    const states = pairs.flatMap((notes) => pairs.map((widgets) => snapshot([...notes, ...widgets])))
    const db = database()
    try {
      const store = await openSqliteRowStorage(db.host, options)
      for (const before of states) {
        for (const after of states) {
          const transition = `${before.versions} → ${after.versions}`
          before.apply(store)
          await store.flush()
          expect(db.rows(), `setup for ${transition}`).toEqual(before.rows)
          const start = db.writes()
          after.apply(store)
          await store.flush()
          const changes = before.versions.filter((v, index) => v !== after.versions[index]).length
          expect(db.rows(), transition).toEqual(after.rows)
          expect(db.writes() - start, transition).toBe(changes)
        }
      }
    } finally {
      db.sqlite.close()
    }
  })

  test("an inner commit stays private and abort restores the last scheduled snapshot", async () => {
    const db = database()
    try {
      const store = await openSqliteRowStorage(db.host, options)
      const original = snapshot([1, 0, 1, 2])
      original.apply(store)
      // The first batch is still queued when the next batch starts.
      for (const { key, value } of original.payloads) expect(store.storage.getItem(key)).toBe(value)
      store.beginBatch()
      store.storage.removeItem("smithers-mvp.notes")
      store.beginBatch()
      store.storage.setItem("smithers-mvp.widgets", "{}")
      store.commitBatch()
      await store.flush()
      expect(store.storage.getItem("smithers-mvp.notes")).toBeNull()
      expect(store.storage.getItem("smithers-mvp.widgets")).toBe("{}")
      expect(db.rows()).toEqual(original.rows)

      store.abortBatch()
      for (const { key, value } of original.payloads) expect(store.storage.getItem(key)).toBe(value)
      expect(() => store.commitBatch()).toThrow("No SQLite persistence batch is open")
      store.storage.removeItem("smithers-mvp.widgets")
      await store.close()
      const remaining = snapshot([1, 0, 0, 0])
      expect(db.rows()).toEqual(remaining.rows)
      const reopened = await openSqliteRowStorage(db.host, options)
      for (const { key, value } of remaining.payloads) expect(reopened.storage.getItem(key)).toBe(value)
      await reopened.close()
    } finally {
      db.sqlite.close()
    }
  })

  test("close drains a queued delete and recreation even when the version key is reused", async () => {
    const db = database()
    try {
      const store = await openSqliteRowStorage(db.host, options)
      const key = "smithers-mvp.notes"
      const original = JSON.stringify({ "s:a": { versionKey: "v1", data: "old" } })
      const replacement = JSON.stringify({ "s:a": { versionKey: "v1", data: "new" } })
      const start = db.writes()
      store.storage.setItem(key, original)
      // A malformed row must fail synchronously without displacing the queued write.
      expect(() => store.storage.setItem(key, '{"s:a":{"versionKey":"v2"}}')).toThrow("invalid envelope")
      expect(store.storage.getItem(key)).toBe(original)
      store.storage.removeItem(key)
      store.storage.setItem(key, replacement)
      expect(store.storage.getItem(key)).toBe(replacement)
      await store.close()
      expect(db.writes() - start).toBe(3)
      expect(() => store.storage.removeItem(key)).toThrow("closed")

      const reopened = await openSqliteRowStorage(db.host, options)
      expect(reopened.storage.getItem(key)).toBe(replacement)
      await reopened.close()
    } finally {
      db.sqlite.close()
    }
  })
})
