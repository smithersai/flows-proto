import * as Descriptor from "@smthrs/registry/Descriptor"
import { Cause, Effect, Option } from "effect"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as Command from "../src/Command.ts"
import * as FlowInvoker from "../src/FlowInvoker.ts"
import * as Route from "../src/Route.ts"

vi.mock("../src/Route.ts", () => ({
  load: vi.fn(() => Effect.succeed({}))
}))

const route = (name: string): Route.Route => {
  const sourcePath = `/flows/${name}/flow.ts`
  return {
    name,
    segments: name.split("/"),
    kind: "module",
    sourcePath,
    description: Option.none(),
    input: new Descriptor.SchemaRefModule({ path: sourcePath, field: "input" }),
    output: new Descriptor.SchemaRefNone({}),
    capabilities: [],
    effects: { reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" },
    modelInvocable: true,
    placement: Option.none(),
    ui: Option.none()
  }
}

const surface = Command.make([route("domains/list"), route("domains")])

describe("CommandSurface", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each(["domains/lst", "domains/list/extra", "domains/", "unknown"])(
    "rejects %s before loading or invoking a prefix",
    async (name) => {
      const commands = await Effect.runPromise(surface)
      const invoke = vi.fn(() => Effect.succeed("unexpected"))
      const result = await Effect.runPromise(
        commands.call(name, {}).pipe(Effect.provide(FlowInvoker.layerNoop({ invoke })), Effect.exit)
      )
      expect(Route.load).not.toHaveBeenCalled()
      expect(invoke).not.toHaveBeenCalled()
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") {
        const failure = Cause.findErrorOption(result.cause)
        expect(Option.isSome(failure) && failure.value.code).toBe("unknown_command")
      }
    }
  )

  it("calls exact route names and preserves command-string arguments", async () => {
    const commands = await Effect.runPromise(surface)
    const invoker = FlowInvoker.layerNoop({ invoke: ({ name, input }) => Effect.succeed({ name, input }) })
    const parsed = await Effect.runPromise(commands.parse("domains list today --count=2"))
    expect(parsed.route.name).toBe("domains/list")
    expect(parsed.input).toEqual({ args: ["today"], count: "2" })
    expect(Route.load).not.toHaveBeenCalled()

    for (const name of ["domains", "domains/list"]) {
      const input = { count: 2 }
      const result = await Effect.runPromise(commands.call(name, input).pipe(Effect.provide(invoker)))
      expect(result).toEqual({ name, input })
    }
    expect(await Effect.runPromise(commands.execute("domains today").pipe(Effect.provide(invoker)))).toEqual({
      name: "domains",
      input: { args: ["today"] }
    })
  })
})
