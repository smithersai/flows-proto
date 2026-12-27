import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { describe, expect, it } from "vitest"
import * as CaseExecutor from "../src/CaseExecutor.ts"
import { EvalError } from "../src/EvalError.ts"
import * as Gate from "../src/Gate.ts"
import * as Regression from "../src/Regression.ts"
import * as Runner from "../src/Runner.ts"
import * as Suite from "../src/Suite.ts"

const report = (
  observations: ReadonlyArray<
    {
      readonly case: string
      readonly scorer: string
      readonly stepKey: string
      readonly kind: "score"
      readonly score: number
      readonly at: string
    }
  >
) => ({
  suite: "s",
  baseline: { version: 1 as const, records: [] },
  run: { runId: "run", suite: "s", cases: [], observations },
  regressions: [],
  nondeterminism: [],
  missing: [],
  samples: observations,
  inconclusive: []
})

describe("Gate", () => {
  it("delegates threshold arithmetic and keeps inconclusive green", async () => {
    const failed = await Effect.runPromiseExit(
      Gate.check(report([{ case: "c", scorer: "s", stepKey: "k", kind: "score", score: 0.2, at: "t" }]), {
        min: 0.5
      })
    )
    expect(failed._tag).toBe("Failure")
    const inconclusive = await Effect.runPromise(
      Gate.check({
        ...report([]),
        run: {
          runId: "run",
          suite: "s",
          cases: [],
          observations: [{
            case: "c",
            scorer: "s",
            stepKey: "k",
            kind: "inconclusive" as const,
            reason: "unavailable",
            at: "t"
          }]
        }
      }, { min: 0.5 })
    )
    expect(inconclusive._tag).toBe("Inconclusive")
  })

  it("preserves inconclusive without configured thresholds", async () => {
    const verdict = await Effect.runPromise(
      Gate.check({
        ...report([]),
        run: {
          runId: "run",
          suite: "s",
          cases: [],
          observations: [{
            case: "c",
            scorer: "s",
            stepKey: "k",
            kind: "inconclusive" as const,
            reason: "unavailable",
            at: "t"
          }]
        }
      })
    )
    expect(Gate.ciGrade(verdict).exitCode).toBe(5)
  })

  it("fails closed on target errors and incomplete regression evidence", async () => {
    const targetFailed = await Effect.runPromise(
      Gate.check({
        ...report([]),
        run: {
          runId: "run",
          suite: "s",
          cases: [{
            case: "crashed",
            error: new EvalError({ code: "executor", message: "target crashed" }),
            observations: []
          }],
          observations: []
        }
      })
    )
    const missing = await Effect.runPromise(
      Gate.check({
        ...report([]),
        missing: [{ side: "run" as const, case: "c", scorer: "s", stepKey: "k" }]
      })
    )
    expect(targetFailed).toMatchObject({ _tag: "Inconclusive", reasons: [expect.stringContaining("target crashed")] })
    expect(missing).toMatchObject({ _tag: "Inconclusive", reasons: [expect.stringContaining("missing run")] })
  })

  it("includes the executor's message for a real run failure", async () => {
    const executor = CaseExecutor.make(() =>
      Effect.fail(new EvalError({ code: "executor", message: "connection refused" }))
    )
    const verdict = await Effect.runPromise(
      Effect.gen(function*() {
        const suite = yield* Suite.make({ name: "s", concurrency: 1, cases: [{ name: "x", input: 1 }] })
        const run = yield* Runner.run(suite, { runId: "run", at: "2026-01-01T00:00:00.000Z" })
        return yield* Gate.check(yield* Regression.compare({ version: 1, records: [] }, run))
      }).pipe(Effect.provide(Layer.succeed(CaseExecutor.CaseExecutor)(executor)))
    )
    expect(Gate.ciGrade(verdict).summary).toContain("connection refused")
  })
})

describe("Gate audit precedence", () => {
  it("returns all audit reasons before evaluating a failing threshold", async () => {
    const verdict = await Effect.runPromise(
      Gate.check({
        ...report([{ case: "c", scorer: "s", stepKey: "k", kind: "score", score: 0.2, at: "t" }]),
        run: {
          ...report([{ case: "c", scorer: "s", stepKey: "k", kind: "score", score: 0.2, at: "t" }]).run,
          cases: [{
            case: "crashed",
            error: new EvalError({ code: "executor", message: "target crashed" }),
            observations: []
          }]
        },
        missing: [{ side: "run" as const, case: "missing", scorer: "s", stepKey: "k" }]
      }, { min: 0.5 })
    )
    expect(verdict).toEqual({
      _tag: "Inconclusive",
      reasons: [
        "case 'crashed' failed: target crashed",
        "missing run observation for missing/s/k"
      ]
    })
  })
})

describe("Gate.ciGrade", () => {
  it("returns a zero exit code for a passing verdict", () => {
    expect(Gate.ciGrade({ _tag: "Passed" })).toEqual({ exitCode: 0, summary: "passed" })
  })

  it("retains the order of all inconclusive reasons in the CI summary", () => {
    const grade = Gate.ciGrade({ _tag: "Inconclusive", reasons: ["run failed", "audit missing"] })
    expect(grade).toEqual({ exitCode: 5, summary: "inconclusive: run failed; audit missing" })
  })
})
