import type { StorageApi } from "@tanstack/db"
import { describe, expect, test } from "bun:test"
import {
  ENVELOPE_QUARANTINE_PREFIX,
  ENVELOPE_STORAGE_KEY,
  ENVELOPE_VERSION,
  openTransactionalStorage,
  STAGED_ENVELOPE_STORAGE_KEY
} from "./TransactionalStorage"

const initial = { a: "seed", b: null }
const read = (storage: StorageApi) => ({ a: storage.getItem("a"), b: storage.getItem("b") })

const setup = async () => {
  const data = new Map<string, string>()
  const writes: Array<[string, string | null]> = []
  const host: StorageApi = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      writes.push([key, value])
      data.set(key, value)
    },
    removeItem: (key) => {
      writes.push([key, null])
      data.delete(key)
    }
  }
  const open = () => openTransactionalStorage(host, { collections: [] })
  const store = await open()
  store.storage.setItem("a", initial.a)
  writes.length = 0
  return { store, host, writes, open }
}

const operations = ["a", "b"].flatMap((key) => [null, "", "value"].map((value) => ({ key, value })))

// One edit before, inside and after an inner batch. Each position has six choices.
const traces = operations.flatMap((first) =>
  operations.flatMap((inner) => operations.map((last) => ({ first, inner, last })))
)

describe("nested localStorage batches", () => {
  test.each(["commit", "abort"])("reads and durable state across an outer %s", async (outcome) => {
    for (const { first, inner, last } of traces) {
      const { store, host, writes, open } = await setup()
      const trace = JSON.stringify({ first, inner, last, outcome })
      // Model the visible snapshot directly. A null cell denotes an absent key.
      let visible: Record<keyof typeof initial, string | null> = initial
      const edit = ({ key, value }: typeof first) => {
        visible = { ...visible, [key]: value }
        if (value === null) store.storage.removeItem(key)
        else store.storage.setItem(key, value)
        expect(read(store.storage), trace).toEqual(visible)
      }

      store.beginBatch()
      edit(first)
      store.batch(() => edit(inner))
      expect(read(store.storage), trace).toEqual(visible)
      edit(last)
      expect(writes, trace).toEqual([])
      if (outcome === "commit") store.commitBatch()
      else store.abortBatch()

      const expected = outcome === "commit" ? visible : initial
      expect(read(store.storage), trace).toEqual(expected)
      const entries = Object.fromEntries(Object.entries(expected).filter(([, value]) => value !== null))
      const live = host.getItem(ENVELOPE_STORAGE_KEY)!
      expect(JSON.parse(live), trace).toEqual({ version: ENVELOPE_VERSION, entries })
      const publish: typeof writes = [
        [STAGED_ENVELOPE_STORAGE_KEY, live],
        [ENVELOPE_STORAGE_KEY, live],
        [STAGED_ENVELOPE_STORAGE_KEY, null]
      ]
      expect(writes, trace).toEqual(outcome === "commit" ? publish : [])
      const reopened = await open()
      expect(reopened.recovery, trace).toBe("clean")
      expect(read(reopened.storage), trace).toEqual(expected)
    }
  })

  test("a synchronous throw after the inner commit cannot leak edits through a later deletion", async () => {
    const { store, writes, open } = await setup()
    expect(() =>
      store.batch(() => {
        store.storage.setItem("a", "changed")
        store.batch(() => store.storage.setItem("b", "discard"))
        throw new Error("cancel outer edit")
      })
    ).toThrow("cancel outer edit")
    expect(writes).toEqual([])
    expect(read(store.storage)).toEqual(initial)

    store.storage.removeItem("a")
    expect(read((await open()).storage)).toEqual({ a: null, b: null })
  })

  test("the first batch after a malformed version stamp starts empty and preserves the original bytes", async () => {
    const { host, open } = await setup()
    // Valid JSON with plausible entries, but the envelope version must be a number.
    const raw = JSON.stringify({ version: String(ENVELOPE_VERSION), entries: { a: "old" } }, null, 2)
    host.setItem(ENVELOPE_STORAGE_KEY, raw)
    const fresh = await open()
    const backup = `${ENVELOPE_QUARANTINE_PREFIX}corrupt`
    expect(fresh.quarantinedKeys).toEqual([backup])
    expect(read(fresh.storage)).toEqual({ a: null, b: null })
    fresh.batch(() => fresh.storage.setItem("b", "new"))
    const reopened = await open()
    expect(read(reopened.storage)).toEqual({ a: null, b: "new" })
    expect(reopened.quarantinedKeys).toEqual([])
    expect(host.getItem(backup)).toBe(raw)
  })

  test("a rejected inner callback rolls back both scopes and leaves the next commit usable", async () => {
    const { store, writes, open } = await setup()
    const reason = new Error("cancel edit")
    const pending = store.batch(async () => {
      store.storage.removeItem("a")
      await store.batch(async () => {
        store.storage.setItem("b", "discard")
        await Promise.resolve()
        throw reason
      })
    })
    const during = read(store.storage)
    await expect(pending).rejects.toBe(reason)
    expect(during).toEqual({ a: null, b: "discard" })
    expect(writes).toEqual([])
    expect(read(store.storage)).toEqual(initial)

    const result = await store.batch(async () => {
      store.storage.setItem("b", "")
      await Promise.resolve()
      expect(writes).toEqual([])
      return "committed"
    })
    expect(result).toBe("committed")
    expect(read((await open()).storage)).toEqual({ a: "seed", b: "" })
  })
})
