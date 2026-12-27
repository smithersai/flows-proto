import { describe, expect, it } from "vitest"
import * as StampExec from "../src/StampExec.ts"

describe("StampExec.resolveArgv", () => {
  it("keeps replacement syntax literal, including repeated stamps", async () => {
    const value = "$& $$ $` $' $1"
    const stamp = StampExec.token("label", value)
    expect(await StampExec.resolveArgv(".", ["plain", `a${stamp}b${stamp}c`, ""])).toEqual([
      "plain",
      `a${value}b${value}c`,
      ""
    ])
  })

  it("expands only tokens present in the original argument", async () => {
    const inner = StampExec.token("inner", "resolved")
    const outer = StampExec.token("outer", inner)
    expect(await StampExec.resolveArgv(".", [outer + inner])).toEqual([inner + "resolved"])
  })
})
