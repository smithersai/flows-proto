import { expect, test } from "bun:test"
import { criticalPath, reachable, type GraphEdge, type NodeTiming } from "./TargetGraph"

// All 2^12 loop-free directed graphs on four labels. Declare dependencies in
// reverse timing order so the two orders disagree when branches tie.
const labels = ["a", "b", "c", "d"]
const kinds = ["data", "gates", "services", "deps"] as const
const candidates = labels.flatMap((from) =>
  labels
    .map((to, i) => ({ from, to, kind: kinds[i] }))
    .filter((edge) => edge.from !== edge.to)
    .reverse()
)

function* graphs() {
  for (let mask = 0; mask < 1 << candidates.length; mask++) {
    const edges = candidates.filter((_, i) => mask & (1 << i))
    // Warshall's algorithm, starting with one-hop paths only. A true
    // diagonal entry therefore witnesses a nonempty cycle.
    const closure = labels.map((from) => labels.map((to) => edges.some((edge) => edge.from === from && edge.to === to)))
    for (let k = 0; k < labels.length; k++) {
      for (const row of closure) {
        for (let j = 0; j < labels.length; j++) row[j] ||= row[k] && closure[k][j]
      }
    }
    yield { mask, edges, closure }
  }
}

test("deps and rdeps equal the rows and columns of the positive transitive closure", () => {
  let count = 0
  for (const { mask, edges, closure } of graphs()) {
    for (const [i, label] of labels.entries()) {
      const context = `graph ${mask}, start ${label}`
      expect([...reachable(edges, label, "deps")].sort(), context).toEqual(labels.filter((_, j) => closure[i][j]))
      expect([...reachable(edges, label, "rdeps")].sort(), context).toEqual(labels.filter((_, j) => closure[j][i]))
    }
    count++
  }
  expect(count).toBe(4096)
})

// On a DAG with nonnegative costs it suffices to score complete chains.
// Enumerate them before considering any durations, including shared suffixes
// once per path. The first maximum wins in root and then declaration order.
const completeChains = (edges: ReadonlyArray<GraphEdge>): string[][] => {
  const extend = (label: string): string[][] => {
    const deps = edges.filter((edge) => edge.from === label)
    if (deps.length === 0) return [[label]]
    return deps.flatMap(({ to }) => extend(to).map((path) => [...path, label]))
  }
  return labels.filter((label) => !edges.some((edge) => edge.to === label)).flatMap(extend)
}

test("criticalPath selects a maximum-duration leaf-to-root chain on every four-label DAG", () => {
  // Each timing independently has no duration, a cache hit, or a 1 or 2 ms run.
  let runs: NodeTiming[][] = [[]]
  for (const label of labels) {
    const rows: NodeTiming[] = [
      { label, status: "skipped" },
      { label, status: "hit", durationMs: 0 },
      { label, status: "ran", durationMs: 1 },
      { label, status: "ran", durationMs: 2 }
    ]
    runs = runs.flatMap((prefix) => rows.map((row) => [...prefix, row]))
  }

  let count = 0
  for (const { edges, closure, mask } of graphs()) {
    if (closure.some((row, i) => row[i])) continue
    const chains = completeChains(edges)
    for (const nodes of runs) {
      const costs = chains.map((path) =>
        path.reduce((sum, label) => sum + (nodes[labels.indexOf(label)].durationMs ?? 0), 0)
      )
      const expected = chains[costs.indexOf(Math.max(...costs))]
      const context = `graph ${mask}, durations ${nodes.map((node) => node.durationMs ?? "-").join(",")}`
      expect(criticalPath(nodes, edges), context).toEqual(expected)
      count++
    }
  }
  expect(count).toBe(543 * 4 ** 4)
})

test("a missing timing row breaks a chain, an untimed row reconnects it, and a correction can shorten it", () => {
  const edges: GraphEdge[] = [
    { from: "app", to: "compile", kind: "deps" },
    { from: "compile", to: "lib", kind: "data" },
    { from: "app", to: "lint", kind: "gates" }
  ]
  const nodes: NodeTiming[] = [
    { label: "app", status: "ran", durationMs: 1 },
    { label: "lib", status: "ran", durationMs: 6 },
    { label: "lint", status: "ran", durationMs: 4 }
  ]
  expect(criticalPath(nodes, edges)).toEqual(["lib"])
  nodes.push({ label: "compile", status: "skipped" })
  expect(criticalPath(nodes, edges)).toEqual(["lib", "compile", "app"])
  nodes.push({ label: "lib", status: "hit", durationMs: 0 })
  expect(criticalPath(nodes, edges)).toEqual(["lint", "app"])
})
