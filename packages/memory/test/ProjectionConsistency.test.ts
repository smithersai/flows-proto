import { DurableWriter } from "@smthrs/database/DurableWriter"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import { describe, expect, it } from "vitest"
import * as Embedding from "../src/Embedding.ts"
import * as MemoryStore from "../src/MemoryStore.ts"
import type * as Namespace from "../src/Namespace.ts"
import * as Fts from "../src/RecallFts.ts"
import * as Semantic from "../src/RecallSemantic.ts"
import * as TestMemory from "../src/test/TestMemory.ts"

const namespace = { kind: "flow", id: "project" } as const
const fact = { namespace, key: "entry", provenance: {}, value: { content: "hello", tags: ["scope:example"] } }
const run = <A, E>(effect: Effect.Effect<A, E, MemoryStore.MemoryStore | SqlClient.SqlClient | DurableWriter>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestMemory.layerWithDatabase), Effect.provide(TestClock.layer())))

describe("Memory projection consistency", () => {
  it("upgrades earlier history once without reordering existing ties", async () => {
    const ids = await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql`DROP TABLE memory_messages`
        yield* sql`CREATE TABLE memory_messages (
        id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, text TEXT, at_ms INTEGER
      )`
        yield* sql`INSERT INTO memory_messages VALUES ('b', 't', 'system', 'second', 0), ('a', 't', 'user', 'first', 0)`
        yield* MemoryStore.make
        const store = yield* MemoryStore.make
        const messages = yield* store.listMessages({ threadId: "t" })
        return messages.map((message) => message.id)
      }).pipe(Effect.provide(TestMemory.layerWithDatabase))
    )
    expect(ids).toEqual(["a", "b"])
  })

  it("ranks custom vectors alongside default model rows", () =>
    run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      const sql = yield* SqlClient.SqlClient
      const writer = yield* DurableWriter
      const inputs: Array<string> = []
      const embedding = Embedding.make((texts) => {
        inputs.push(...texts)
        return Effect.succeed(texts.map(() => [1, 0]))
      })
      const vectorStore = Semantic.makeSqlVectorStore({ sql, write: writer.write })
      const options = { vectorStore, model: "custom" }
      const decorated = Semantic.decorateStore(store, Semantic.makeProjector(options), embedding)
      yield* decorated.putFact(fact)
      expect(yield* vectorStore.list(["flow-project"])).toHaveLength(2)
      const rows = yield* Semantic.recall({ banks: ["flow-project"], query: "hello" }, options).pipe(
        Effect.provideService(Embedding.Embedding, embedding)
      )
      expect(rows.map((row) => row.text)).toEqual(["hello"])
      expect(inputs).toEqual([JSON.stringify(fact.value), "hello"])
      const wrong = yield* Effect.flip(
        Semantic.recall({ banks: ["flow-project"], query: "hello" }, {
          ...options,
          model: "missing"
        }).pipe(Effect.provideService(Embedding.Embedding, embedding))
      )
      expect(wrong.code).toBe("embedding_unavailable")
    })))

  it("rejects message IDs from another thread and rolls back thread creation", () =>
    run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      const message = { threadId: "a", id: "same", role: "user", text: "first", at: 0 }
      yield* store.appendMessage(message)
      yield* store.appendMessage(message)
      expect((yield* Effect.flip(store.appendMessage({ ...message, threadId: "b" }))).code).toBe("store")
      expect(yield* store.getThread("b")).toBeUndefined()
      expect(yield* store.listMessages({ threadId: "a" })).toEqual([message])
    })))

  it("backfills the text indexed by a live write, including escaped strings", () =>
    run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      yield* store.putFact(fact)
      yield* store.putFact({ ...fact, key: "before", value: "first\nalpha" })
      yield* store.enableFts("flow")
      yield* store.putFact({ ...fact, key: "after", value: "first\nalpha" })
      expect((yield* store.searchFts({ namespace, query: "alpha" })).map((row) => row.key).sort())
        .toEqual(["after", "before"])
      expect(yield* store.searchFts({ namespace, query: "tags" })).toEqual([])
      expect(yield* store.searchFts({ namespace, query: "hello" })).toHaveLength(1)
    })))

  it("filters before limiting FTS and recall even past the initial page", () =>
    run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      yield* store.enableFts("flow")
      for (let i = 0; i < 70; i++) {
        yield* store.putNote({
          namespace,
          id: String(i),
          text: "hello hello hello",
          tags: [],
          provenance: {},
          status: i === 0 ? "rejected" : "accepted"
        })
      }
      yield* store.putFact({ ...fact, value: { content: "hello dear world", tags: ["scope:example"] } })
      const tagGroups = [{ tags: ["scope:example"], match: "all_strict" }] as const
      const rows = yield* store.searchFts({ namespace, query: "hello", limit: 1, tagGroups, status: "accepted" })
      expect(rows.map((row) => row.key)).toEqual(["entry"])
      const hits = yield* Fts.recall({ banks: ["flow-project"], query: "hello", tagGroups, maxTokens: 256 })
      expect(hits.map((row) => row.key)).toEqual(["entry"])
    })))

  it("rolls back projection removal if deletion of an expired fact fails", () =>
    run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      const sql = yield* SqlClient.SqlClient
      yield* store.enableFts("flow")
      yield* store.putFact({ ...fact, ttlMs: 0 })
      yield* sql`CREATE TRIGGER fail_gc BEFORE DELETE ON memory_facts
        BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`
      expect((yield* Effect.flip(store.deleteExpiredFacts)).code).toBe("store")
      expect(yield* sql`SELECT fact_key FROM memory_facts`).toEqual([{ fact_key: "entry" }])
      expect(yield* sql`SELECT record_id FROM memory_vectors`).toEqual([{ record_id: "entry" }])
      expect(yield* sql`SELECT record_id FROM memory_fts_flow`).toEqual([{ record_id: "entry" }])
    })))

  it("collects only expired facts and their vector and FTS projections", () =>
    run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      const sql = yield* SqlClient.SqlClient
      yield* store.enableFts("flow")
      yield* store.putFact({ ...fact, ttlMs: 1 })
      yield* store.putFact({ ...fact, namespace: { ...namespace, kind: "agent" }, ttlMs: 1 })
      yield* store.putFact({ ...fact, namespace: { ...namespace, id: "other" } })
      yield* store.putNote({ namespace, id: "entry", text: "keep", provenance: {}, tags: [] })
      yield* TestClock.adjust("1 millis")
      expect(yield* store.deleteExpiredFacts).toBe(2)
      expect(yield* store.deleteExpiredFacts).toBe(0)
      const expected = [{ namespace_id: "other", record_kind: "fact" }, {
        namespace_id: "project",
        record_kind: "note"
      }]
      expect(yield* sql`SELECT namespace_id, record_kind FROM memory_fts_flow ORDER BY namespace_id`).toEqual(expected)
      expect(yield* sql`SELECT namespace_id, record_kind FROM memory_vectors ORDER BY namespace_id`).toEqual(expected)
    })))
})

const projectTag: ReadonlyArray<Namespace.TagGroup> = [{ tags: ["scope:project"], match: "all_strict" }]

describe("FTS limits", () => {
  const excludedText = "alpha alpha alpha"
  const keptText = "alpha filler filler filler"

  for (const filter of ["pending", "superseded", "expired", "tags"] as const) {
    it(`applies the limit after the ${filter} filter`, async () => {
      const keys = await run(Effect.gen(function*() {
        const store = yield* MemoryStore.MemoryStore
        yield* store.enableFts("flow")
        if (filter === "expired") {
          yield* store.putFact({ namespace, key: "excluded", value: excludedText, ttlMs: 0, provenance: {} })
        } else {
          yield* store.putNote({
            namespace,
            id: "excluded",
            text: excludedText,
            tags: ["scope:other"],
            provenance: {},
            status: filter === "pending" ? "pending" : "accepted"
          })
        }
        yield* store.putNote({
          namespace,
          id: "kept",
          text: keptText,
          tags: ["scope:project"],
          provenance: {},
          supersedes: filter === "superseded" ? ["excluded"] : []
        })
        const rows = yield* store.searchFts({
          namespace,
          query: "alpha",
          limit: 1,
          tagGroups: filter === "tags" ? projectTag : undefined
        })
        return rows.map((row) => row.key)
      }))
      expect(keys).toEqual(["kept"])
    })
  }
})

describe("putNote supersedes replay", () => {
  const oldNote: MemoryStore.PutNoteInput = { namespace, id: "old", text: "old", tags: [], provenance: {} }
  const newNote: MemoryStore.PutNoteInput = { namespace, id: "new", text: "new", tags: [], provenance: {} }

  it("rejects a replay that requests a missing edge", async () => {
    const failure = await run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      yield* store.putNote(oldNote)
      yield* store.putNote(newNote)
      return yield* Effect.flip(store.putNote({ ...newNote, supersedes: ["old"] }))
    }))
    expect(failure.code).toBe("supersede_conflict")
  })

  it("accepts an identical replay, including after a later supersede call", async () => {
    const ids = await run(Effect.gen(function*() {
      const store = yield* MemoryStore.MemoryStore
      yield* store.putNote(oldNote)
      yield* store.putNote({ ...oldNote, id: "older" })
      yield* store.putNote({ ...newNote, supersedes: ["old"] })
      yield* store.putNote({ ...newNote, supersedes: ["old"] })
      yield* store.supersede({ supersederId: "new", targetId: "older" })
      yield* store.putNote({ ...newNote, supersedes: ["old"] })
      const notes = yield* store.listNotes({ namespace })
      return notes.map((note) => note.id)
    }))
    expect(ids).toEqual(["new"])
  })
})
