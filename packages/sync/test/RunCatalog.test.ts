/**
 * Snapshot and live subscription consistency for the workspace catalog.
 *
 * @since 0.1.0
 */
import type { JournalEvent } from "@smthrs/journal"
import { Effect, Fiber, Stream } from "effect"
import { describe, expect, it } from "vitest"
import * as RunCatalog from "../src/RunCatalog.ts"

const runId = (id: string) => id as JournalEvent.RunId
const ids = [runId("a"), runId("b"), runId("c")]
const end = runId("end")

type History = ReadonlyArray<JournalEvent.RunId>

function* histories(prefix: History = []): Generator<History> {
  yield prefix
  if (prefix.length === 4) return
  for (const id of ids) yield* histories([...prefix, id])
}

// The server sorts catalog snapshots itself. Compare membership including
// multiplicity here, and check publication order on the streams below.
const expectMembers = (actual: History, expected: ReadonlyArray<string>, context?: string) => {
  expect([...actual].sort(), context).toEqual([...expected].sort())
}

// A fresh final registration lets each observer drain even trailing duplicates
// without guessing the number of notifications or waiting for a quiet period.
const observe = (catalog: RunCatalog.Service) =>
  catalog.changes.pipe(
    Stream.takeUntil((id) => id === end),
    Stream.runCollect,
    Effect.forkChild({ startImmediately: true })
  )

describe("RunCatalog.makeMemory", () => {
  it("partitions first registrations between a snapshot and live changes at every subscription point", () =>
    Effect.gen(function*() {
      let cases = 0
      for (const history of histories()) {
        // Use the first position in the full history, including for duplicates
        // whose first registration predates the second subscription.
        const first = history.filter((id, index) => history.indexOf(id) === index)
        for (let cut = 0; cut <= history.length; cut++) {
          const { catalog, register } = yield* RunCatalog.makeMemory()
          const early = yield* observe(catalog)
          for (const id of history.slice(0, cut)) yield* register(id)
          const snapshot = yield* catalog.list
          const late = yield* observe(catalog)
          for (const id of history.slice(cut)) yield* register(id)
          yield* register(end)

          const before = first.filter((id) => history.indexOf(id) < cut)
          const after = first.filter((id) => history.indexOf(id) >= cut)
          const context = JSON.stringify({ history, cut })
          expectMembers(snapshot, before, context)
          expect(Array.from(yield* Fiber.join(early)), context).toEqual([...first, end])
          expect(Array.from(yield* Fiber.join(late)), context).toEqual([...after, end])
          expectMembers(yield* catalog.list, [...first, end], context)
          cases++
        }
      }
      // Each of the 3^n histories of length n has n + 1 subscription points.
      expect(cases).toBe(547)
    }).pipe(Effect.runPromise))

  it("keeps a follower live after another stops and registers only when the effect runs", () =>
    Effect.gen(function*() {
      const { catalog, register } = yield* RunCatalog.makeMemory()
      const deferred = register(runId("later"))
      const follower = yield* observe(catalog)
      const oneShot = yield* catalog.changes.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true })
      )
      yield* register(runId("first"))
      expect(Array.from(yield* Fiber.join(oneShot))).toEqual(["first"])
      expect(yield* catalog.list).toEqual(["first"])

      yield* deferred
      yield* deferred
      yield* register(end)
      expect(Array.from(yield* Fiber.join(follower))).toEqual(["first", "later", end])
      expectMembers(yield* catalog.list, ["first", "later", end])
    }).pipe(Effect.runPromise))

  it("retains unobserved registrations and scopes duplicate suppression to each workspace", () =>
    Effect.gen(function*() {
      const left = yield* RunCatalog.makeMemory()
      const right = yield* RunCatalog.makeMemory()
      const shared = runId("shared")
      yield* left.register(shared)
      expect(yield* left.catalog.list).toEqual([shared])
      expect(yield* right.catalog.list).toEqual([])

      const leftChanges = yield* observe(left.catalog)
      const rightChanges = yield* observe(right.catalog)
      yield* right.register(shared)
      yield* left.register(shared)
      yield* left.register(runId("left"))
      yield* right.register(runId("right"))
      yield* left.register(end)
      yield* right.register(end)

      expect(Array.from(yield* Fiber.join(leftChanges))).toEqual(["left", end])
      expect(Array.from(yield* Fiber.join(rightChanges))).toEqual([shared, "right", end])
      expectMembers(yield* left.catalog.list, [shared, "left", end])
      expectMembers(yield* right.catalog.list, [shared, "right", end])
    }).pipe(Effect.runPromise))
})
