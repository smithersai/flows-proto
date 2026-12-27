import { Result } from "effect"
import { describe, expect, it } from "vitest"
import * as Cell from "../src/Cell.ts"

const read = (reply: string) => Result.getOrThrow(Cell.extract(reply))

describe("Cell.extract fence boundaries", () => {
  it("keeps backticks surrounded by text in the body", () => {
    const body = "\"alpha ``` beta ``` gamma\""
    expect(read("```cell\n" + body + "\n```").source.text).toBe(body)
  })

  it("does not treat an embedded marker as a missing close", () => {
    expect(Cell.extract("```cell\n\"alpha ``` beta\"")._tag).toBe("Failure")
  })

  it("lets a wider block quote a shorter fence on its own line", () => {
    const body = "alpha\n```\nomega"
    expect(read("````cell\n" + body + "\n````").source.text).toBe(body)
  })

  it("keeps compact closes and closing markers followed by prose", () => {
    expect(read("```js\nalpha```  \nmore").source.text).toBe("alpha")
    expect(read("```js\nbeta\n``` more").source.text).toBe("beta")
  })

  it("preserves block counts, order, deduplication and mixed tags", () => {
    const blocks = ["```text\nignored\n```", "```js\nalpha\n````", "```cell\nalpha\n```", "```TS\nbeta\n```"]
    const result = read(blocks.join("\n"))
    expect(result.blocks).toBe(3)
    expect(result.source.text).toBe("alpha\nbeta")
    expect(result.source.language).toBe("typescript")
  })

  it("keeps the original bytes before a closing newline", () => {
    expect(read("```cell\r\nalpha\r\nbeta\r\n```").source.text).toBe("alpha\r\nbeta\r")
    expect(read("```cell\n```").source.text).toBe("")
  })
})
