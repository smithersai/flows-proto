import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { PatternError } from "../src/PatternError.ts"
import * as ReviewLoop from "../src/ReviewLoop.ts"

const verdicts = [
  { value: true, approves: true },
  { value: "approved", approves: true },
  { value: { approved: true }, approves: true },
  { value: false, approves: false },
  { value: null, approves: false },
  { value: "rejected", approves: false },
  { value: { approved: 1 }, approves: false },
  { value: { accepted: true }, approves: false }
] as const

type Script = ReadonlyArray<typeof verdicts[number]>

function* scripts(length: number): Generator<Script> {
  if (length === 0) {
    yield []
    return
  }
  for (const prefix of scripts(length - 1)) {
    for (const verdict of verdicts) yield [...prefix, verdict]
  }
}

describe("ReviewLoop.run", () => {
  it("matches the first approving prefix or the exhausted draft for every 1–3 round script", async () => {
    // Revising adds the one-based round number. The draft after n revisions
    // is therefore known independently of the order in which callbacks run.
    const draft = (n: number) => 10 + n * (n + 1) / 2
    expect.assertions(8 + 8 ** 2 + 8 ** 3)
    for (const maxRounds of [1, 2, 3]) {
      for (const script of scripts(maxRounds)) {
        const first = script.findIndex((verdict) => verdict.approves)
        const last = first === -1 ? maxRounds - 1 : first
        const expected = first === -1
          ? { output: draft(last), review: script[last]?.value, approved: false, exhausted: true }
          : draft(last)
        const calls: Array<unknown> = []

        const result = await Effect.runPromise(ReviewLoop.run(10, {
          maxRounds,
          produce: (input) => {
            calls.push(["produce", input])
            return Effect.succeed(input)
          },
          review: (output, round) => {
            calls.push(["review", output, round])
            return Effect.succeed(script[round - 1]?.value)
          },
          revise: (state) => {
            calls.push(["revise", state])
            return Effect.succeed(state.output + state.round)
          }
        }))

        expect({ result, calls }, JSON.stringify(script)).toStrictEqual({
          result: expected,
          calls: [
            ["produce", 10],
            ...script.slice(0, last).flatMap(({ value }, i) => [
              ["review", draft(i), i + 1],
              ["revise", { output: draft(i), review: value, round: i + 1 }]
            ]),
            ["review", draft(last), last + 1]
          ]
        })
      }
    }
  })

  it.each(["produce", "review-2", "revise-2", "review-3"])(
    "propagates failure at %s without further work",
    async (stage) => {
      const failure = { stage }
      const calls: Array<string> = []
      const step = <A>(name: string, value: A) => {
        calls.push(name)
        return name === stage ? Effect.fail(failure) : Effect.succeed(value)
      }
      const loop = ReviewLoop.run("draft", {
        maxRounds: 3,
        produce: (input) => step("produce", input),
        review: (_, round) => step(`review-${round}`, false),
        revise: ({ output, round }) => step(`revise-${round}`, output)
      })
      const stages = ["produce", "review-1", "revise-1", "review-2", "revise-2", "review-3"]
      expect(await Effect.runPromise(Effect.flip(loop))).toBe(failure)
      expect(calls).toEqual(stages.slice(0, stages.indexOf(stage) + 1))
    }
  )

  it("rejects invalid limits before production and accepts the largest safe limit", async () => {
    let produced = 0
    const run = (maxRounds: number) =>
      ReviewLoop.run("draft", {
        maxRounds,
        produce: (input) => {
          produced++
          return Effect.succeed(input)
        },
        review: () => Effect.succeed(true),
        revise: () => Effect.die(new Error("An approved draft must not be revised"))
      })

    for (const limit of [-1, 0, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const error = await Effect.runPromise(Effect.flip(run(limit)))
      expect(error).toBeInstanceOf(PatternError)
      expect(error.code).toBe("invalid_decorator")
    }
    expect(produced).toBe(0)
    expect(await Effect.runPromise(run(Number.MAX_SAFE_INTEGER))).toBe("draft")
    expect(produced).toBe(1)
  })
})
