import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import * as Baseline from "../src/Baseline.ts"
import * as Regression from "../src/Regression.ts"

const baseline = {
  version: 1 as const,
  records: [{ suite: "s", case: "c", scorer: "x", stepKey: "old", score: 0.9 }]
}
const run = (stepKey: string, score: number) => ({
  runId: "run",
  suite: "s",
  cases: [],
  observations: [{ case: "c", scorer: "x", stepKey, kind: "score" as const, score, at: "t" }]
})

describe("Regression", () => {
  it("distinguishes a changed key regression from same-key nondeterminism", async () => {
    const changed = await Effect.runPromise(Regression.compare(baseline, run("new", 0.2)))
    const same = await Effect.runPromise(Regression.compare(baseline, run("old", 0.2)))
    expect(changed.regressions).toHaveLength(1)
    expect(changed.nondeterminism).toHaveLength(0)
    expect(same.regressions).toHaveLength(0)
    expect(same.nondeterminism).toHaveLength(1)
  })

  it("matches duplicate same-step scores independently of either input order", async () => {
    const scores = [0.2, 0.8, 0.2]
    const records = scores.map((score) => ({ ...baseline.records[0]!, score }))
    const observations = scores.map((score) => run("old", score).observations[0]!)
    for (const expected of [records, [records[1]!, records[0]!, records[2]!]]) {
      for (const actual of [observations, [observations[0]!, observations[2]!, observations[1]!]]) {
        const result = await Effect.runPromise(
          Regression.compare({ version: 1, records: expected }, { ...run("old", 0), observations: actual })
        )
        expect(result.regressions).toEqual([])
        expect(result.nondeterminism).toEqual([])
        expect(result.missing).toEqual([])
      }
    }
  })

  it("compares only baseline records from the run's suite", async () => {
    const multiSuite = {
      version: 1 as const,
      records: [...baseline.records, { ...baseline.records[0]!, suite: "other", case: "elsewhere" }]
    }
    const result = await Effect.runPromise(Regression.compare(multiSuite, run("old", 0.9)))
    expect(result.regressions).toEqual([])
    expect(result.nondeterminism).toEqual([])
    expect(result.missing).toEqual([])
  })

  it("reports missing baseline evidence when only another suite matches", async () => {
    const result = await Effect.runPromise(
      Regression.compare(baseline, { ...run("old", 0.9), suite: "other" })
    )
    expect(result.missing).toEqual([{ side: "baseline", case: "c", scorer: "x", stepKey: "old" }])
  })

  it("never pairs different case and scorer tuples containing a null character", async () => {
    // Each split yields the same string if the two names are joined with a null character.
    const parts = ["a", "", "b", "🌱", "c"]
    const names = parts.slice(1).map((_, i) => ({
      case: parts.slice(0, i + 1).join("\u0000"),
      scorer: parts.slice(i + 1).join("\u0000")
    }))
    for (const left of names) {
      for (const right of names) {
        if (left === right) continue
        const actual = run("new", 0.1)
        const report = await Effect.runPromise(
          Regression.compare(
            { ...baseline, records: [{ ...baseline.records[0]!, ...left }] },
            { ...actual, observations: [{ ...actual.observations[0]!, ...right }] }
          )
        )
        expect(report.regressions).toEqual([])
        expect(report.missing).toEqual([
          { side: "run", ...left, stepKey: "old" },
          { side: "baseline", ...right, stepKey: "new" }
        ])
      }
    }
  })

  it("retains missing observations", async () => {
    const result = await Effect.runPromise(
      Regression.compare(baseline, { runId: "run", suite: "s", cases: [], observations: [] })
    )
    expect(result.missing).toEqual([{ side: "run", case: "c", scorer: "x", stepKey: "old" }])
  })

  it("matches repeated scorer observations by step key before array order", async () => {
    const repeated = {
      version: 1 as const,
      records: [
        { suite: "s", case: "c", scorer: "x", stepKey: "a", score: 0.2 },
        { suite: "s", case: "c", scorer: "x", stepKey: "b", score: 0.8 }
      ]
    }
    const result = await Effect.runPromise(
      Regression.compare(repeated, {
        runId: "run",
        suite: "s",
        cases: [],
        observations: [
          { case: "c", scorer: "x", stepKey: "b", kind: "score" as const, score: 0.8, at: "t" },
          { case: "c", scorer: "x", stepKey: "a", kind: "score" as const, score: 0.2, at: "t" }
        ]
      })
    )
    expect(result.regressions).toEqual([])
    expect(result.nondeterminism).toEqual([])
    expect(result.missing).toEqual([])
  })
})
