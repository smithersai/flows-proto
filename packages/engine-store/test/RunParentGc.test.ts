/**
 * Exercise the engine's SQLite schema directly. A retention job can delete
 * runs in bulk without going through DurableEngineState (issue #81).
 */
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { statements } from "../src/internal/EngineStateSchema.ts"

const runs = ["a", "b", "c", "d"]
const possibleEdges = runs.flatMap((child) =>
  runs.filter((parent) => parent !== child).map((parent) => ({ child, parent }))
).map((edge, index) => ({ ...edge, seq: index + 1 }))

const subsets = <A>(items: ReadonlyArray<A>) =>
  items.reduce<Array<Array<A>>>((sets, item) => [...sets, ...sets.map((set) => [...set, item])], [[]])

// Strip edges to roots until none remain. A nonempty fixed point contains a cycle.
const acyclic = (edges: ReadonlyArray<(typeof possibleEdges)[number]>) => {
  while (edges.length > 0) {
    const children = new Set(edges.map((edge) => edge.child))
    const next = edges.filter((edge) => children.has(edge.parent))
    if (next.length === edges.length) return false
    edges = next
  }
  return true
}

describe("SQLite run-parent retention", () => {
  let db: DatabaseSync
  let insertEdge: StatementSync
  let edges: StatementSync

  beforeEach(() => {
    db = new DatabaseSync(":memory:")
    // Only the columns referenced by the engine-owned schema are needed.
    db.exec("CREATE TABLE flows_runs (run_id TEXT PRIMARY KEY, status TEXT, heartbeat_at_ms INTEGER)")
    for (const statement of statements) db.exec(statement.ddl)
    const insert = db.prepare("INSERT INTO flows_runs (run_id) VALUES (?)")
    for (const run of runs) insert.run(run)
    insertEdge = db.prepare("INSERT INTO flows_run_parents (child_id, parent_id, seq) VALUES (?, ?, ?)")
    edges = db.prepare("SELECT child_id AS child, parent_id AS parent, seq FROM flows_run_parents ORDER BY seq")
  })

  afterEach(() => db.close())

  it("leaves exactly the induced subgraph for every four-run DAG and every bulk deletion", () => {
    const prune = db.prepare("DELETE FROM flows_runs WHERE run_id IN (SELECT value FROM json_each(?))")
    const rows = db.prepare("SELECT run_id FROM flows_runs ORDER BY run_id")
    const runIds = () => rows.all().map((row) => row.run_id)
    const deletions = subsets(runs)
    const graphs = subsets(possibleEdges).filter(acyclic)
    expect(graphs).toHaveLength(543)
    expect(deletions).toHaveLength(16)

    for (const graph of graphs) {
      for (const edge of graph) insertEdge.run(edge.child, edge.parent, edge.seq)
      db.exec("SAVEPOINT original")
      for (const deleted of deletions) {
        const live = new Set(runs.filter((run) => !deleted.includes(run)))
        const expected = graph.filter(({ child, parent }) => live.has(child) && live.has(parent))
        const context = JSON.stringify({ graph, deleted })
        prune.run(JSON.stringify(deleted))
        expect(runIds(), context).toEqual([...live])
        expect(edges.all(), context).toEqual(expected)
        db.exec("ROLLBACK TO original")
        expect(runIds(), context).toEqual(runs)
        expect(edges.all(), context).toEqual(graph)
      }
      db.exec("RELEASE original; DELETE FROM flows_run_parents")
    }
  })

  it("preserves sequence bounds and edge identity across rejected writes", () => {
    insertEdge.run("b", "a", 0)
    insertEdge.run("c", "b", Number.MAX_SAFE_INTEGER)
    expect(() => insertEdge.run("b", "a", 1)).toThrow(/UNIQUE/)
    for (const invalid of [-1, 0.5, 9007199254740992n]) {
      expect(() => insertEdge.run("d", "c", invalid)).toThrow(/CHECK/)
    }
    expect(edges.all()).toEqual([
      { child: "b", parent: "a", seq: 0 },
      { child: "c", parent: "b", seq: Number.MAX_SAFE_INTEGER }
    ])
  })

  it("rolls back a failed prune and lets a committed replacement reverse the old relationship", () => {
    db.exec(`
      INSERT INTO flows_run_parents (child_id, parent_id, seq)
      VALUES ('b', 'a', 1), ('c', 'b', 2), ('d', 'a', 3)
    `)
    const original = edges.all()
    db.exec("BEGIN; DELETE FROM flows_runs WHERE run_id = 'b'")
    expect(edges.all()).toEqual([{ child: "d", parent: "a", seq: 3 }])
    // A later constraint failure aborts the transaction, including trigger writes.
    expect(() => db.exec("INSERT OR ROLLBACK INTO flows_runs (run_id) VALUES ('a')")).toThrow(/UNIQUE/)
    expect(edges.all()).toEqual(original)
    expect(db.prepare("SELECT run_id FROM flows_runs WHERE run_id = 'b'").get()).toEqual({ run_id: "b" })

    db.exec(`
      BEGIN;
      DELETE FROM flows_runs WHERE run_id = 'b';
      INSERT INTO flows_runs (run_id) VALUES ('b');
      INSERT INTO flows_run_parents (child_id, parent_id, seq) VALUES ('a', 'b', 4);
      COMMIT;
    `)
    expect(edges.all()).toEqual([
      { child: "d", parent: "a", seq: 3 },
      { child: "a", parent: "b", seq: 4 }
    ])
  })
})
