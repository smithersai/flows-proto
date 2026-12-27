import * as Flow from "@smthrs/core/Flow"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { EvalError } from "../src/EvalError.ts"
import * as Regression from "../src/Regression.ts"
import * as Report from "../src/Report.ts"

describe("Report", () => {
  it("renders stable JSON and concise Markdown", async () => {
    const result = await Effect.runPromise(
      Regression.compare(
        { version: 1, records: [] },
        { runId: "run", suite: "s", cases: [], observations: [] }
      )
    )
    expect(Report.json(result)).toContain("\"suite\":\"s\"")
    expect(Report.markdown(result)).toContain("# Evaluation report: s")
  })

  it("renders target failures in Markdown", async () => {
    const result = await Effect.runPromise(
      Regression.compare(
        { version: 1, records: [] },
        {
          runId: "run",
          suite: "s",
          cases: [{
            case: "crashed",
            error: new EvalError({ code: "executor", message: "connection refused" }),
            observations: []
          }],
          observations: []
        }
      )
    )
    expect(Report.markdown(result)).toContain("| crashed | connection refused |")
  })

  it("keeps Date, Map, Set, bigint, and cyclic outputs in JSON", async () => {
    const cyclic: { self?: unknown } = {}
    cyclic.self = cyclic
    const outputs: ReadonlyArray<readonly [unknown, unknown]> = [
      [new Date("2026-01-01T00:00:00.000Z"), "2026-01-01T00:00:00.000Z"],
      [new Map([["a", 1]]), { $map: [["a", 1]] }],
      [new Set([1]), { $set: [1] }],
      [1n, { $bigint: "1" }],
      [cyclic, { self: { $circular: true } }]
    ]
    const target = Flow.make({ name: "target" })
    for (const [output, expected] of outputs) {
      const result = await Effect.runPromise(
        Regression.compare(
          { version: 1, records: [] },
          {
            runId: "run",
            suite: "s",
            cases: [{ case: "c", execution: { output, stepKey: "k", latencyMs: 0, target }, observations: [] }],
            observations: []
          }
        )
      )
      expect(JSON.parse(Report.json(result)).run.cases[0].execution.output).toEqual(expected)
    }
  })
})
