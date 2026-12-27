import { describe, expectTypeOf, it } from "@effect/vitest"
import { Effects, Flow, Graph, Node } from "@smthrs/core"
import * as Schema from "effect/Schema"
import { expect } from "vitest"
import { PatternError } from "../src/PatternError.ts"
import * as WithCache from "../src/WithCache.ts"

describe("WithCache", () => {
  it("rejects an unsealed inner flow", () => {
    const inner = Flow.make({
      input: Schema.String,
      output: Schema.String,
      body: (input) => Node.succeed(input)
    })

    try {
      WithCache.withCache(inner)
      throw new Error("expected withCache to fail")
    } catch (error) {
      expect(error).toBeInstanceOf(PatternError)
      expect(error).toMatchObject({ code: "invalid_decorator" })
    }
  })

  it("rejects declared effects that are expected or have a non-sealed tier", () => {
    for (const options of [{ mode: "expected" }, { mode: "hermetic", tier: "compensable" }] as const) {
      const inner = Flow.make({
        input: Schema.String,
        output: Schema.String,
        effects: Effects.make({ reads: [], writes: [], onConflict: "serialize", ...options }),
        body: (input) => Node.succeed(input)
      })
      expect(() => WithCache.withCache(inner)).toThrow(expect.objectContaining({ code: "invalid_decorator" }))
    }
  })

  it("marks the wrapper sealed without emitting an unconsumed marker", () => {
    const inner = Flow.make({
      name: "read",
      input: Schema.String,
      output: Schema.String,
      effects: Effects.make({
        reads: ["workspace/**"],
        writes: [],
        mode: "hermetic",
        onConflict: "serialize"
      }),
      body: () => Node.dynamic({ output: Schema.String })
    })
    const cached = WithCache.withCache(inner)
    const graph = Graph.build(cached, "file")
    expect((cached as typeof inner).name).toBe("withCache(read)")
    expect((cached as typeof inner).effects).toMatchObject({ mode: "hermetic", tier: "sealed" })
    expect(Graph.nodes(graph).some((node) => JSON.stringify(node.keyMaterial).includes("StepKeyCache"))).toBe(false)
    expect(Graph.nodes(graph).filter((node) => node.kind === "Dynamic")).toHaveLength(1)
  })

  it("does not expose an unsupported TTL option", () => {
    expectTypeOf(WithCache.withCache).parameters.toEqualTypeOf<[inner: Flow.Any]>()
  })
})

describe("WithCache nesting", () => {
  it("accepts an already sealed wrapper and keeps a single inner step", () => {
    const inner = Flow.make({
      name: "read",
      input: Schema.String,
      output: Schema.String,
      effects: Effects.make({
        reads: ["workspace/**"],
        writes: [],
        mode: "hermetic",
        onConflict: "serialize"
      }),
      body: () => Node.dynamic({ output: Schema.String })
    })
    const once = WithCache.withCache(inner)
    const twice = WithCache.withCache(once)
    const graph = Graph.build(twice, "file")

    expect((once as typeof inner).effects).toMatchObject({ tier: "sealed" })
    expect((twice as typeof inner).name).toBe("withCache(withCache(read))")
    expect((twice as typeof inner).effects).toMatchObject({
      reads: ["workspace/**"],
      writes: [],
      mode: "hermetic",
      tier: "sealed"
    })
    expect(Graph.nodes(graph).filter((node) => node.kind === "Dynamic")).toHaveLength(1)
  })
})
