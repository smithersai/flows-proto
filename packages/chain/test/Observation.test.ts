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

  it("preserves every UTF-16 code unit except hard line breaks, isolated and between breaks", () => {
    // LF, VT, FF, CR, NEL, line separator and paragraph separator.
    const breaks = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x2028, 0x2029])
    for (let code = 0; code <= 0xffff; code++) {
      const unit = String.fromCharCode(code)
      const message = `|${unit}|\v${unit}\f`
      // A break joins VT and FF into one run. Even a horizontal space separates them.
      const line = breaks.has(code) ? "| | " : `|${unit}| ${unit} `
      const observation = Observation.make("script_failed", message)
      const label = `UTF-16 unit 0x${code.toString(16)}`
      expect(Observation.render(observation), label).toBe(`[script_failed] ${line}`)
      expect(observation.message, label).toBe(message)
    }
  })

  it("renders one context line", () => {
    expect(Observation.render(Observation.make("shape", "no block"))).toBe("[shape] no block")
  })
})
