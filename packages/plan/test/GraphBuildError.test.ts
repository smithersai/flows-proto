import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { GraphBuildError, GraphBuildErrorCode } from "../src/GraphBuildError.ts"

describe("GraphBuildError", () => {
  it("is a tagged error naming the site and the fix", () => {
    const error = new GraphBuildError({
      code: "recursion_requires_boundary",
      node: "counter/count-to-100",
      path: [],
      message: "A flow cannot call itself inline. Use .to() to hand off, or .child() for a boundary."
    })
    expect(error).toBeInstanceOf(Error)
    expect(error._tag).toBe("@smthrs/plan/GraphBuildError")
    expect(error.code).toBe("recursion_requires_boundary")
    expect(error.node).toBe("counter/count-to-100")
  })

  it("rejects an unrecognized code at decode time", () => {
    expect(() => Schema.decodeUnknownSync(GraphBuildErrorCode)("unknown_build_error")).toThrow()
  })

  it("closes the code set", () => {
    expect(GraphBuildErrorCode.literals).toEqual([
      "planned_value_computed",
      "invalid_all_member",
      "invalid_continuation",
      "recursion_requires_boundary",
      "placement_requires_boundary",
      "cyclic_payload",
      "payload_too_deep",
      "graph_too_deep"
    ])
  })
})

describe("GraphBuildError planned value site", () => {
  it("keeps ambiguous path segments separate and carries the fix as the error message", () => {
    const message = "A planned value cannot be computed on. Move the computation into a step."
    const error = new GraphBuildError({
      code: "planned_value_computed",
      node: "counter/read",
      path: ["totals.daily", "", "0"],
      message
    })
    expect(error.path).toEqual(["totals.daily", "", "0"])
    expect(error.message).toBe(message)
  })
})
