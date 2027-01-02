import * as ChildProcess from "effect/unstable/process/ChildProcess"
import { describe, expect, it } from "vitest"
import * as CommandLine from "../src/CommandLine.ts"

// Read just the literal shell grammar needed by this domain. Quoted fragments
// concatenate with adjacent bare fragments, including an escaped apostrophe.
// An empty quoted fragment starts a word, whereas a separator alone does not.
const readWords = (line: string): Array<string> => {
  const words: Array<string> = []
  let word: string | undefined
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const char = line.charAt(i)
    if (!quoted && char === " ") {
      if (word !== undefined) words.push(word)
      word = undefined
      continue
    }
    word ??= ""
    if (char === "'") {
      quoted = !quoted
    } else if (quoted || /[a-z-]/.test(char)) {
      word += char
    } else if (char === "\\" && line[i + 1] === "'") {
      word += "'"
      i++
    } else {
      throw new Error("Unexpected bare character at " + i + " in " + JSON.stringify(line))
    }
  }
  if (quoted) throw new Error("Unclosed quote in " + JSON.stringify(line))
  if (word !== undefined) words.push(word)
  return words
}

describe("CommandLine argument boundaries", () => {
  it("preserves literal argv or the raw shell line for every ordered pair of short arguments", () => {
    const alphabet = ["a", " ", "\n", "'", "\"", "\\", "|", "$", "λ"]
    const tokens = new Set(["", ...alphabet, ...alphabet.flatMap((a) => alphabet.map((b) => a + b))])
    const shell = "/my shell's/bin"
    let pairs = 0
    for (const first of tokens) {
      for (const second of tokens) {
        const args = [first, second]
        const raw = `tool ${first} ${second}`
        const literal = CommandLine.render(ChildProcess.make("tool", args))
        expect(readWords(literal), literal).toEqual(["tool", first, second])
        expect(CommandLine.render(ChildProcess.make("tool", args, { shell: false }))).toBe(literal)
        expect(CommandLine.render(ChildProcess.make("tool", args, { shell: true }))).toBe(raw)
        const custom = CommandLine.render(ChildProcess.make("tool", args, { shell }))
        expect(readWords(custom), custom).toEqual([shell, "-c", raw])
        pairs++
      }
    }
    expect(pairs).toBe(8_281)
  })

  it.each([
    {},
    { cwd: "/first" },
    { env: { STAGE: "first" } },
    { cwd: "/first", env: { STAGE: "first" } }
  ])("preserves stage order and leftmost options %j across all four-stage pipeline shapes", (options) => {
    const a = ChildProcess.make("my tool", ["a|b", ""], { shell: false, ...options })
    const b = ChildProcess.make("emit", ["$value"], { shell: true, cwd: "/second" })
    const c = ChildProcess.make("collect", ["x y"], { shell: "/my shell", env: { STAGE: "third" } })
    // The final argument uses every punctuation mark allowed in a bare resource token.
    const d = ChildProcess.make("end", ["|", "user@host:/a-b/c_d.0,+x=10%"], { cwd: "/last", env: { STAGE: "last" } })
    const pipe = ChildProcess.pipeTo
    const shapes = [
      pipe(pipe(pipe(a, b), c), d),
      pipe(pipe(a, pipe(b, c)), d),
      pipe(pipe(a, b), pipe(c, d)),
      pipe(a, pipe(pipe(b, c), d)),
      pipe(a, pipe(b, pipe(c, d)))
    ]
    for (const pipeline of shapes) {
      expect(CommandLine.render(pipeline)).toBe(
        "'my tool' 'a|b' '' | emit $value | '/my shell' -c 'collect x y' | end '|' user@host:/a-b/c_d.0,+x=10%"
      )
      expect(CommandLine.cwd(pipeline)).toBe(options.cwd)
      expect(CommandLine.env(pipeline)).toStrictEqual(options.env)
    }
  })
})
