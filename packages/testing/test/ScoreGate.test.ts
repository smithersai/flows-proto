import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as ScoreGate from "../src/ScoreGate.ts"
import { ScoreGateError } from "../src/TestingError.ts"

const samples: ReadonlyArray<ScoreGate.ScoreSample> = [
  { case: "first", stepKey: "first-key", scorer: "quality", kind: "score", value: 0.9 },
  { case: "second", stepKey: "second-key", scorer: "quality", kind: "score", value: 0.8 }
]

const expectFailure = async (
  effect: Effect.Effect<unknown, ScoreGateError>,
  code: string,
  threshold: number,
  actual: number
) => {
  const error = await Effect.runPromise(effect.pipe(Effect.flip))
  expect(error).toBeInstanceOf(ScoreGateError)
  expect(error.code).toBe(code)
  expect(error.threshold).toBe(threshold)
  if (Number.isNaN(actual)) expect(Number.isNaN(error.actual)).toBe(true)
  else expect(error.actual).toBeCloseTo(actual)
}

describe("ScoreGate", () => {
  it("passes mean, minimum, and per-case gates", async () => {
    await expect(Effect.runPromise(ScoreGate.expectScores(samples).mean(0.8))).resolves.toEqual({ _tag: "Passed" })
    await expect(Effect.runPromise(ScoreGate.expectScores(samples).min(0.8))).resolves.toEqual({ _tag: "Passed" })
    await expect(Effect.runPromise(ScoreGate.expectScores(samples).perCase({ first: 0.9, second: 0.8 }))).resolves
      .toEqual({
        _tag: "Passed"
      })
  })

  it("reports a mean threshold miss", async () => {
    await expectFailure(ScoreGate.expectScores(samples).mean(0.86), "mean_below_threshold", 0.86, 0.85)
  })

  it("reports a minimum threshold miss", async () => {
    await expectFailure(ScoreGate.expectScores(samples).min(0.85), "min_below_threshold", 0.85, 0.8)
  })

  it("reports a per-case threshold miss", async () => {
    await expectFailure(ScoreGate.expectScores(samples).perCase({ second: 0.85 }), "case_below_threshold", 0.85, 0.8)
  })

  it("grades inconclusive observations without turning them into score failures", async () => {
    const verdict = await Effect.runPromise(
      ScoreGate.expectScores([
        { case: "first", stepKey: "first-key", scorer: "quality", kind: "inconclusive", reason: "judge unavailable" }
      ]).mean(0.9)
    )
    expect(verdict).toEqual({ _tag: "Inconclusive", reasons: ["judge unavailable", "No score samples for mean gate"] })
  })

  it("rejects invalid scores", async () => {
    await expectFailure(
      ScoreGate.expectScores([{
        case: "first",
        stepKey: "first-key",
        scorer: "quality",
        kind: "score",
        value: Number.NaN
      }]).mean(0.5),
      "invalid_score",
      0,
      Number.NaN
    )
  })

  it("distinguishes invalid scores from threshold misses one representable step from the endpoints", async () => {
    const score = (value: number) => ScoreGate.expectScores([{ ...samples[0]!, kind: "score", value }])
    for (const value of [-Number.MIN_VALUE, 1 + Number.EPSILON]) {
      const error = await Effect.runPromise(Effect.flip(score(value).min(0)))
      expect(error).toMatchObject({ code: "invalid_score", actual: value })
    }
    const belowOne = 1 - Number.EPSILON / 2
    const miss = await Effect.runPromise(Effect.flip(score(belowOne).mean(1)))
    expect(miss).toMatchObject({ code: "mean_below_threshold", threshold: 1, actual: belowOne })
    const zeroMiss = await Effect.runPromise(Effect.flip(score(0).min(Number.MIN_VALUE)))
    expect(zeroMiss).toMatchObject({ code: "min_below_threshold", threshold: Number.MIN_VALUE, actual: 0 })
  })

  it("rejects invalid thresholds", async () => {
    await expectFailure(ScoreGate.expectScores(samples).mean(1.1), "invalid_threshold", 1.1, 1.1)
    await expectFailure(ScoreGate.expectScores(samples).min(Number.NaN), "invalid_threshold", Number.NaN, Number.NaN)
    await expectFailure(ScoreGate.expectScores(samples).perCase({ first: -0.1 }), "invalid_threshold", -0.1, -0.1)
  })
})

describe("ScoreGate.suite", () => {
  const cases: ReadonlyArray<ScoreGate.SuiteCase<string>> = [
    { name: "first", input: "a", minScore: 0.7 },
    { name: "second", input: "b" }
  ]
  const sampleFor = (name: string, value: number): ScoreGate.ScoreSample => ({
    case: name,
    stepKey: `${name}-key`,
    scorer: "quality",
    kind: "score",
    value
  })

  it("continues after a case runner throws before returning an effect", async () => {
    const report = await Effect.runPromise(
      ScoreGate.suite({
        cases,
        run: ({ name }) => {
          if (name === "first") throw new Error("no judge")
          return Effect.succeed([sampleFor(name, 1)])
        }
      })
    )
    expect(report.cases.map((item) => item.verdict._tag)).toEqual(["Inconclusive", "Scored"])
    expect(report.samples).toEqual([sampleFor("second", 1)])
    expect(ScoreGate.ciGrade(report).exitCode).toBe(5)
  })

  it("retains an inconclusive judge result even without gates", async () => {
    const sample = { ...sampleFor("second", 1), kind: "inconclusive" as const, reason: "no judge" }
    const report = await Effect.runPromise(
      ScoreGate.suite({ cases: [{ name: "second", input: "b" }], run: () => Effect.succeed([sample]) })
    )
    expect(report.cases[0]?.verdict).toEqual({ _tag: "Inconclusive", reasons: ["no judge"] })
    expect(report.samples).toEqual([sample])
    expect(ScoreGate.ciGrade(report).exitCode).toBe(5)
  })

  it("checks each case against its own minimum even when names repeat", async () => {
    const repeated = [{ name: "x", input: 0.6, minScore: 0.9 }, { name: "x", input: 0.6, minScore: 0.5 }]
    const run = ({ name, input }: ScoreGate.SuiteCase<number>) => Effect.succeed([sampleFor(name, input)])
    await expectFailure(ScoreGate.suite({ cases: repeated, run }), "case_below_threshold", 0.9, 0.6)
    const report = await Effect.runPromise(
      ScoreGate.suite({ cases: [{ name: "x", input: 1, minScore: 0.9 }, ...repeated.slice(1)], run })
    )
    expect(report.verdict._tag).toBe("Passed")
  })

  it("weights individual samples and applies separate minimums to repeated cases", async () => {
    // Scores are integer half-points. Count points and compare by cross multiplication
    // so the oracle never averages case means or relies on a floating-point cutoff.
    const points = [0, 1, 2]
    const batches = [[], ...points.map((x) => [x]), ...points.flatMap((x) => points.map((y) => [x, y]))]
    expect(new Set(batches.map((batch) => batch.join(","))).size).toBe(13)
    const model = (first: ReadonlyArray<number>, second: ReadonlyArray<number>, gates: ScoreGate.SuiteGates) => {
      const all = [...first, ...second]
      const total = all.filter((x) => x === 1).length + 2 * all.filter((x) => x === 2).length
      if (gates.mean !== undefined && 2 * total < 3 * all.length) {
        return { code: "mean_below_threshold", threshold: 0.75, actual: total / (2 * all.length) }
      }
      if (gates.min !== undefined && all.includes(0)) {
        return { code: "min_below_threshold", threshold: 0.5, actual: 0 }
      }
      if (first.includes(0)) return { code: "case_below_threshold", threshold: 0.5, actual: 0 }
      if (second.some((x) => x < 2)) {
        return { code: "case_below_threshold", threshold: 1, actual: second.includes(0) ? 0 : 0.5 }
      }
      const reasons: Array<string> = []
      if (all.length === 0 && gates.mean !== undefined) reasons.push("No score samples for mean gate")
      if (all.length === 0 && gates.min !== undefined) reasons.push("No score samples for min gate")
      for (const batch of [first, second]) {
        if (batch.length === 0) reasons.push("No score samples for case repeat")
      }
      return reasons.length === 0 ? { _tag: "Passed" } : { _tag: "Inconclusive", reasons }
    }

    // 13 ordered batches per invocation, with all four global gate configurations.
    for (const first of batches) {
      for (const second of batches) {
        for (const gates of [{}, { mean: 0.75 }, { min: 0.5 }, { mean: 0.75, min: 0.5 }]) {
          const run = ScoreGate.suite({
            cases: [
              { name: "repeat", input: first, minScore: 0.5 },
              { name: "repeat", input: second, minScore: 1 }
            ],
            run: ({ name, input }) => Effect.succeed(input.map((x) => sampleFor(name, x / 2))),
            gates
          })
          const result = await Effect.runPromise(Effect.match(run, {
            onFailure: ({ code, threshold, actual }) => ({ code, threshold, actual }),
            onSuccess: (report) => report.verdict
          }))
          expect(result, JSON.stringify({ first, second, gates })).toEqual(model(first, second, gates))
        }
      }
    }
  })

  it("retains ordered judge reasons and later scores across a runner defect despite failing gates", async () => {
    const unavailable = (reason: string): ScoreGate.ScoreSample => ({
      case: "first",
      stepKey: "review",
      scorer: "quality",
      kind: "inconclusive",
      reason
    })
    const partial = [unavailable("offline"), sampleFor("first", 0), unavailable("timed out")]
    const last = sampleFor("last", 0.5)
    const report = await Effect.runPromise(
      ScoreGate.suite({
        cases: [...cases, { name: "last", input: "c" }],
        run: ({ name }) =>
          name === "second"
            ? Effect.die(new Error("judge crashed"))
            : Effect.succeed(name === "first" ? partial : [last]),
        gates: { mean: 1, min: 1 }
      })
    )
    expect(report.samples).toEqual([...partial, last])
    expect(report.cases.map((item) => item.verdict)).toEqual([
      { _tag: "Inconclusive", reasons: ["offline", "timed out"] },
      { _tag: "Inconclusive", reasons: [expect.stringContaining("judge crashed")] },
      { _tag: "Scored" }
    ])
    expect(report.verdict).toEqual({
      _tag: "Inconclusive",
      reasons: ["offline", "timed out", expect.stringContaining("Case 'second'")]
    })
    expect(ScoreGate.ciGrade(report).exitCode).toBe(5)
  })

  it("runs every case, applies gates, and passes", async () => {
    const report = await Effect.runPromise(
      ScoreGate.suite({
        cases,
        run: (suiteCase) => Effect.succeed([sampleFor(suiteCase.name, 0.9)]),
        gates: { mean: 0.8, min: 0.7 }
      })
    )
    expect(report.verdict).toEqual({ _tag: "Passed" })
    expect(report.cases).toHaveLength(2)
    expect(report.samples).toHaveLength(2)
    expect(ScoreGate.ciGrade(report).exitCode).toBe(0)
  })

  it("fails with a typed ScoreGateError on a gate miss", async () => {
    const error = await Effect.runPromise(
      ScoreGate.suite({
        cases,
        run: (suiteCase) => Effect.succeed([sampleFor(suiteCase.name, 0.6)]),
        gates: { mean: 0.8 }
      }).pipe(Effect.flip)
    )
    expect(error).toBeInstanceOf(ScoreGateError)
    expect(error.code).toBe("mean_below_threshold")
  })

  it("grades environment faults inconclusive with CI exit code 5, never failed", async () => {
    const report = await Effect.runPromise(
      ScoreGate.suite({
        cases,
        run: (suiteCase) =>
          suiteCase.name === "first"
            ? Effect.fail(new Error("judge unavailable"))
            : Effect.succeed([sampleFor(suiteCase.name, 0.1)]),
        gates: { mean: 0.99 }
      })
    )
    expect(report.verdict._tag).toBe("Inconclusive")
    const grade = ScoreGate.ciGrade(report)
    expect(grade.exitCode).toBe(5)
    expect(grade.summary).toContain("judge unavailable")
  })
})
