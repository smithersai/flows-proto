import { SchemaRefNone } from "@smthrs/registry/Descriptor"
import { Cause, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import * as CommandTree from "../src/CommandTree.ts"
import type * as Route from "../src/Route.ts"

const route = (name: string, segments: ReadonlyArray<string>): Route.Route => ({
  name,
  segments,
  kind: "module",
  sourcePath: "unused.ts",
  description: Option.none(),
  input: new SchemaRefNone({}),
  output: new SchemaRefNone({}),
  capabilities: [],
  effects: { reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" },
  modelInvocable: false,
  placement: Option.none(),
  ui: Option.none()
})

describe("CommandTree", () => {
  it("resolves the longest route prefix and preserves the remaining tokens", async () => {
    const parent = route("domains", ["domains"])
    const child = route("domains/list", ["domains", "list"])
    const grandchild = route("domains/group/add", ["domains", "group", "add"])
    const tree = await Effect.runPromise(CommandTree.make([parent, child, grandchild]))

    await expect(Effect.runPromise(CommandTree.resolve(tree, ["domains", "list", "--limit", "5"])))
      .resolves.toEqual({ route: child, rest: ["--limit", "5"] })
    await expect(Effect.runPromise(CommandTree.resolve(tree, ["domains", "group", "one"])))
      .resolves.toEqual({ route: parent, rest: ["group", "one"] })
  })

  it("traverses routes in stable segment order", async () => {
    const routes = [
      route("zebra", ["zebra"]),
      route("domains/list", ["domains", "list"]),
      route("domains", ["domains"]),
      route("alpha", ["alpha"])
    ]
    const tree = await Effect.runPromise(CommandTree.make(routes))

    expect(CommandTree.traverse(tree).map(({ name }) => name)).toEqual([
      "alpha",
      "domains",
      "domains/list",
      "zebra"
    ])
  })

  it("rejects duplicate segment paths", async () => {
    const first = route("domains/list", ["domains", "list"])
    const second = route("other-name", ["domains", "list"])
    const exit = await Effect.runPromise(Effect.exit(CommandTree.make([first, second])))

    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const failure = Cause.findErrorOption(exit.cause)
      expect(Option.isSome(failure) && failure.value.code).toBe("duplicate_route")
    }
  })
})
