import { Cause, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Command from "../src/Command.ts"
import * as FlowInvoker from "../src/FlowInvoker.ts"
import * as CommandLine from "../src/internal/CommandLine.ts"
import * as SchemaBridge from "../src/internal/SchemaBridge.ts"
import type * as Route from "../src/Route.ts"

const markdownRoute = (name: string): Route.Route =>
  ({ name, segments: name.split("/"), kind: "markdown", description: Option.none() }) as unknown as Route.Route

const callFailure = (name: string) =>
  Effect.runPromise(
    Effect.gen(function*() {
      const commands = yield* Command.make([markdownRoute("review"), markdownRoute("review/list")])
      return yield* Effect.flip(commands.call(name, {}))
    }).pipe(Effect.provide(FlowInvoker.layerNoop()))
  )

describe("Command", () => {
  it("lexes quotes and escapes before parsing flags", async () => {
    const argv = await Effect.runPromise(
      CommandLine.lex(
        "review --title='fix bug' --number=4821 --tag one --tag=two --no-draft -- --literal value\\ with\\ spaces"
      )
    )
    expect(argv).toEqual([
      "review",
      "--title=fix bug",
      "--number=4821",
      "--tag",
      "one",
      "--tag=two",
      "--no-draft",
      "--",
      "--literal",
      "value with spaces"
    ])
    expect(CommandLine.parseFlags(argv.slice(1))).toEqual({
      args: ["--literal", "value with spaces"],
      options: {
        title: "fix bug",
        number: "4821",
        tag: ["one", "two"],
        draft: false
      }
    })
  })

  it("does not evaluate shell syntax", async () => {
    const argv = await Effect.runPromise(CommandLine.lex("review '$HOME' \"$(whoami)\" `uname`"))
    expect(argv).toEqual(["review", "$HOME", "$(whoami)", "`uname`"])
  })

  it("calls only an exact route name", async () => {
    // A markdown body fails in `Route.load`, so `unsupported_body` proves the route was selected.
    expect((await callFailure("review/list")).code).toBe("unsupported_body")
    expect((await callFailure("review/missing")).code).toBe("unknown_command")
  })

  it("parses flags named after Object.prototype members", () => {
    const { options } = CommandLine.parseFlags(["--constructor", "x", "--toString", "a", "--toString", "b"])
    expect(Object.entries(options)).toEqual([["constructor", "x"], ["toString", ["a", "b"]]])
  })

  it("reports unterminated quotes as parse failures", async () => {
    const exit = await Effect.runPromise(Effect.exit(CommandLine.lex("review 'unterminated")))
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const failure = Cause.findErrorOption(exit.cause)
      expect(Option.isSome(failure) && failure.value.code).toBe("parse_failed")
    }
  })

  it("preserves zero when encoding a numeric output", async () => {
    expect(await Effect.runPromise(SchemaBridge.encodeOutput(Schema.Number, 0))).toBe(0)
  })

  it("classifies output schema failures as encoding failures", async () => {
    const exit = await Effect.runPromise(
      Effect.exit(SchemaBridge.encodeOutput(Schema.Number, "not-a-number"))
    )

    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const failure = Cause.findErrorOption(exit.cause)
      expect(Option.isSome(failure) && failure.value.code).toBe("encode_failed")
    }
  })
})
