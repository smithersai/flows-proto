import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, it } from "vitest"
import type { LineageEdge } from "../src/Frame.ts"
import * as Memory from "../src/MemoryTimeTravelStore.ts"

const owner = { hostId: "host", pid: 1, nonce: "nonce" }
const runs = ["root", "a", "b", "c"]
const frame = { lineageId: "root/main", seq: 2 }

// Every non-root run chooses one earlier parent, a branch point before,
// at or after the cut, and whether it still depends on its parent.
function* trees(edges: ReadonlyArray<LineageEdge> = []): Generator<ReadonlyArray<LineageEdge>> {
  const childRunId = runs[edges.length + 1]
  if (childRunId === undefined) {
    yield edges
    return
  }
  for (const parentRunId of runs.slice(0, edges.length + 1)) {
    for (const parentSeq of [1, 2, 3]) {
      for (const attached of [false, true]) {
        yield* trees([...edges, { parentRunId, parentSeq, childRunId, kind: "child", attached }])
      }
    }
  }
}

// Decide each edge independently by walking up its unique path. The edge
// itself may be detached, but no strict ancestor on the path may be.
const crossesCut = (edge: LineageEdge, tree: ReadonlyArray<LineageEdge>): boolean => {
  let current = edge
  while (current.parentRunId !== "root") {
    current = tree.find((ancestor) => ancestor.childRunId === current.parentRunId)!
    if (!current.attached) return false
  }
  return current.parentSeq > frame.seq
}

const byChild = (edges: ReadonlyArray<LineageEdge>) =>
  [...edges].sort((left, right) => left.childRunId.localeCompare(right.childRunId))

describe("memory store lineage isolation", () => {
  it("archives only the root suffix and runs connected to it by an unbroken attached path", () => {
    const records = runs.flatMap((runId) =>
      [1, 2, 3].map((seq) => ({
        runId,
        seq,
        eventId: `${runId}-${seq}`,
        lineageId: `${runId}/main`,
        payload: { seq }
      }))
    )
    const anchor = ({ runId, seq, lineageId }: Memory.JournalRecord) => ({
      runId,
      frame: { lineageId, seq },
      changeId: `change-${seq}`
    })
    const snapshots = records.map(anchor)
    let checked = 0
    for (const tree of trees()) {
      const affected = tree.filter((edge) => crossesCut(edge, tree))
      const attached = affected.filter((edge) => edge.attached)
      const detached = affected.filter((edge) => !edge.attached)
      const removed = new Set(attached.map((edge) => edge.childRunId))
      const archived = records.filter(({ runId, seq }) => runId === "root" ? seq > frame.seq : removed.has(runId))
      const retained = records.filter((record) => !archived.includes(record))

      // Supply children before parents so a single pass over the rows cannot
      // accidentally stand in for transitive traversal.
      const store = Memory.make(structuredClone({ records, snapshots, edges: [...tree].reverse() }))
      const descendants = Effect.runSync(store.descendants("root", frame))
      const result = Effect.runSync(store.archiveAndTruncate("root", frame, [], owner))
      const state = store.state()
      const observed = {
        attached: byChild(descendants.attached),
        detached: byChild(descendants.detached),
        count: result.archived,
        orphaned: byChild(result.orphaned),
        archived: state.archived,
        retained: state.records,
        snapshots: state.snapshots,
        edges: byChild(state.edges)
      }
      expect(observed, JSON.stringify(tree)).toEqual({
        attached,
        detached,
        count: archived.length,
        orphaned: detached,
        archived,
        retained,
        snapshots: retained.map(anchor),
        edges: tree.filter((edge) => !removed.has(edge.childRunId))
      })
      checked++
    }
    expect(checked).toBe(1296) // (1 × 2 × 3) parent choices × (3 × 2)³ edge labels
  })

  it("keeps a nested fork readable after archiving its source and then rewinding its parent", () => {
    const start = { lineageId: "child/main", seq: 1 }
    const end = { ...start, seq: 3 }
    const child = { runId: "child", lineageId: start.lineageId }
    const decision = "flows.engine.run-decision"
    const attempt = { stepKeyDigest: "step", attempt: 0 }
    const first = { frame: start, changeId: "old", planDigest: "plan-1" }
    const last = { frame: end, changeId: "new", planDigest: "plan-2" }
    const store = Memory.make({
      edges: [{ parentRunId: "root", parentSeq: 3, childRunId: "child", kind: "child", attached: true }],
      records: [
        { runId: "root", lineageId: frame.lineageId, seq: 2, eventId: "keep", payload: null },
        { runId: "root", lineageId: frame.lineageId, seq: 3, eventId: "spawn", payload: null },
        { ...child, seq: 1, eventId: "initial", eventType: decision, payload: { state: { done: false } } },
        { ...child, seq: 2, eventId: "start", eventType: "flows.engine.attempt-started", payload: attempt },
        { ...child, seq: 3, eventId: "finish", eventType: decision, payload: { state: { done: true } } }
      ],
      snapshots: [{ runId: "child", ...first }, { runId: "child", ...last }]
    })
    const fork = Effect.runSync(store.createFork("child", end))
    const nested = Effect.runSync(store.createFork(fork.runId, end))

    expect(Effect.runSync(store.archiveAndTruncate("root", frame, [], owner))).toEqual({
      archived: 4,
      orphaned: [fork.edge]
    })
    expect(Effect.runSync(store.archiveAndTruncate(fork.runId, start, [], owner))).toEqual({
      archived: 2,
      orphaned: [nested.edge]
    })

    // The same lineage and sequence now have three distinct histories.
    const read = (runId: string) => ({
      state: Effect.runSync(store.stateAt(runId, end)),
      attempts: Effect.runSync(store.attemptsAt(runId, end)),
      snapshot: Effect.runSync(store.snapshotAt(runId, end)),
      archivedStart: Effect.runSync(store.archivedAt(runId, start.seq)),
      archivedEnd: Effect.runSync(store.archivedAt(runId, end.seq))
    })
    expect(read("child")).toEqual({
      state: undefined,
      attempts: [],
      snapshot: undefined,
      archivedStart: true,
      archivedEnd: true
    })
    expect(read(fork.runId)).toEqual({
      state: JSON.stringify({ done: false }),
      attempts: [],
      snapshot: { runId: fork.runId, ...first },
      archivedStart: false,
      archivedEnd: true
    })
    expect(read(nested.runId)).toEqual({
      state: JSON.stringify({ done: true }),
      attempts: [attempt],
      snapshot: { runId: nested.runId, ...last },
      archivedStart: false,
      archivedEnd: false
    })
  })

  it("requires settled ancestors even across a detached fork, but allows live siblings and descendants", () => {
    const edges: ReadonlyArray<LineageEdge> = [
      { parentRunId: "root", parentSeq: 1, childRunId: "a", kind: "fork", attached: false },
      { parentRunId: "a", parentSeq: 1, childRunId: "b", kind: "child", attached: true },
      { parentRunId: "a", parentSeq: 1, childRunId: "c", kind: "continuation", attached: true }
    ]
    const paths = {
      root: ["root"],
      a: ["root", "a"],
      b: ["root", "a", "b"],
      c: ["root", "a", "c"]
    }
    const at = { lineageId: "main", seq: 1 }
    const records = runs.map((runId) => ({ ...at, runId, eventId: runId, payload: runId }))
    for (let mask = 0; mask < 2 ** runs.length; mask++) {
      const liveRuns = new Set(runs.filter((_, index) => (mask & (1 << index)) !== 0))
      for (const [parentRunId, path] of Object.entries(paths)) {
        const store = Memory.make({ edges, records, liveRuns })
        const before = store.state()
        const context = `parent=${parentRunId}, live=${[...liveRuns].join(",")}`
        const exit = Effect.runSync(Effect.exit(store.createFork(parentRunId, at)))
        expect(Exit.isFailure(exit), context).toBe(path.some((id) => liveRuns.has(id)))
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause), context).toMatchObject({ code: "live_parent" })
          expect(store.state(), context).toEqual(before)
        } else {
          expect(store.state().edges, context).toEqual([
            ...edges,
            { parentRunId, parentSeq: 1, childRunId: exit.value.runId, kind: "fork", attached: false }
          ])
        }
      }
    }
  })
})
