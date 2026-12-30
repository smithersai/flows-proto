import { afterEach, describe, expect, it, vi } from "vitest"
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

afterEach(() => {
  vi.useRealTimers()
})

describe("stamp substitution", () => {
  const encoded = (text: string): string => `{smthrs:stamp:${Buffer.from(text, "utf8").toString("base64url")}}`
  const stamp = (value: unknown): string => encoded(JSON.stringify({ name: "case", value }))

  it("reads buildTime when the arguments are resolved", async () => {
    const argument = `--built=${stamp({ _tag: "Stamp", name: "buildTime" })}`
    vi.useFakeTimers({ toFake: ["Date"] })
    for (const instant of ["2024-02-29T12:34:56.789Z", "2025-01-01T00:00:00.000Z"]) {
      vi.setSystemTime(new Date(instant))
      expect(await StampExec.resolveArgv(".", [argument])).toEqual([`--built=${instant}`])
    }
  })

  it("replaces unknown stamp names and value tags with empty text", async () => {
    const unknownName = stamp({ _tag: "Stamp", name: "unrecognized" })
    const unknownTag = stamp({ _tag: "Other", name: "buildTime" })
    expect(await StampExec.resolveArgv(".", [`a${unknownName}b`, unknownTag, `${stamp({})}c`])).toEqual(["ab", "", "c"])
  })

  it("preserves Unicode, malformed token syntax and the input array", async () => {
    const argv = [`<${StampExec.token("label", "café ✓")}>`, "{smthrs:stamp:}", "{smthrs:stamp:a b}"]
    const original = [...argv]
    expect(await StampExec.resolveArgv(".", argv)).toEqual(["<café ✓>", "{smthrs:stamp:}", "{smthrs:stamp:a b}"])
    expect(argv).toEqual(original)
    expect(await StampExec.resolveArgv(".", [])).toEqual([])
  })

  it("rejects a well-formed token whose payload is not JSON", async () => {
    await expect(StampExec.resolveArgv(".", ["ok", encoded("not json")])).rejects.toThrow(SyntaxError)
  })
})
