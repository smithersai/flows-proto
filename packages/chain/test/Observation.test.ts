import { describe, expect, it } from "vitest"
import * as Observation from "../src/Observation.ts"

describe("Observation", () => {
  it("builds a typed observation", () => {
    expect(Observation.make("catalog", `"x" is not a catalog entry`)).toEqual({
      kind: "catalog",
      message: `"x" is not a catalog entry`
    })
  })

  it("keeps multiline failures on one context line without rewriting journal text", () => {
    const message = "first\r\nsecond\n\nthird\rfourth\u2028fifth\u2029sixth\u0085last"
    const observation = Observation.make("call_failed", message)
    expect(Observation.render(observation)).toBe("[call_failed] first second third fourth fifth sixth last")
    expect(observation.message).toBe(message)
  })

  it("renders one context line", () => {
    expect(Observation.render(Observation.make("shape", "no block"))).toBe("[shape] no block")
  })
})
