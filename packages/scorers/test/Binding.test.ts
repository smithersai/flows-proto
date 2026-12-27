import * as Flow from "@smthrs/core/Flow"
import * as Effect from "effect/Effect"
import { describe, expect, expectTypeOf, it } from "vitest"
import * as Binding from "../src/Binding.ts"
import * as Scorer from "../src/Scorer.ts"

describe("Binding", () => {
  it("preserves the scorer's custom error type when binding", async () => {
    const failure = { _tag: "JudgeUnavailable" } as const
    const scorer = Scorer.make<typeof failure>({
      id: "packages/scorers/test/Binding/judge",
      version: "1",
      score: () => Effect.fail(failure)
    })
    const binding = Binding.make({ scorer, appliesTo: Flow.make({ name: "target" }) })

    expectTypeOf(binding.scorer).toEqualTypeOf<Scorer.Scorer<typeof failure>>()
    expect(binding.scorer).toBe(scorer)
    expect(await Effect.runPromise(Effect.flip(binding.scorer.score({ input: 1, output: 2 })))).toBe(failure)
  })

  it("does not modify the target declaration", () => {
    const target = Flow.make({ name: "target" })
    const scorer = Scorer.make({
      id: "packages/scorers/test/Binding/score",
      version: "1",
      name: "score",
      score: () => Effect.succeed({ score: 1 })
    })
    const binding = Binding.make({
      scorer,
      appliesTo: target,
      groundTruth: "expected",
      context: { rubric: "exact" }
    })
    expectTypeOf(binding).toEqualTypeOf<Binding.Binding>()
    expect(binding.appliesTo).toBe(target)
    expect(binding.sampling).toBe("all")
    expect(binding.context).toEqual({ rubric: "exact" })
    expect(target.name).toBe("target")
  })
})
