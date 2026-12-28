import { describe, expect, test } from "bun:test"
import { scrubToolEcho } from "./MessageScrub"

const echo = "{\"action\":\"list\"}"

describe("assistant formatting", () => {
  test("preserves code and aligned text exactly without an echo", () => {
    const text = "\n    def f():\n        if ready:\n            return 1\n\n\nkey\t\tvalue  \n"
    expect(scrubToolEcho(text)).toBe(text)
  })

  test("preserves ordinary and unfinished JSON during streaming", () => {
    const text = "  {\"action\":\"other\"}\n    {\"action\":\"list\""
    expect(scrubToolEcho(text)).toBe(text)
  })

  test("removes consecutive echo lines without losing indentation or CRLF", () => {
    const text = `def f():\r\n    ${echo}  \r\n${echo}\r\n    return 1\r\n`
    expect(scrubToolEcho(text)).toBe("def f():\r\n    return 1\r\n")
  })

  test("cleans just the inline join and keeps tabs and blank lines", () => {
    expect(scrubToolEcho(`\t\tbefore ${echo} after\n\n\nname   value`)).toBe("\t\tbefore after\n\n\nname   value")
  })

  test("strips standalone and boundary echoes", () => {
    expect(scrubToolEcho(`  ${echo}\t`)).toBe("")
    expect(scrubToolEcho(`${echo} hello ${echo}`)).toBe("hello")
    expect(scrubToolEcho(`${echo}\nhello\n${echo}`)).toBe("hello")
  })

  test("does not insert a separator between adjacent words", () => {
    expect(scrubToolEcho("a{ \"action\":\"execute\",\"args\":{\"value\":\"}\"}}b")).toBe("ab")
  })
})
