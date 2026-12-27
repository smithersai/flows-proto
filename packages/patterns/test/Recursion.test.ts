import { describe, it } from "@effect/vitest"
import { Flow, Graph, Node } from "@smthrs/core"
import * as Schema from "effect/Schema"
import { expect } from "vitest"
import { PatternError } from "../src/PatternError.ts"
import * as Recursion from "../src/Recursion.ts"

const child = Flow.make({
  input: Schema.Unknown,
  output: Schema.Unknown,
  body: (input) => Node.succeed(input)
})

describe("Recursion", () => {
  it("declares a child under an attenuated envelope", () => {
    const recursive = Recursion.recurse({ child, fuel: 4, depth: 3, fanout: 2 })

    expect(Flow.isFlow(recursive)).toBe(true)
    expect(recursive.body?.("root").ast._tag).toBe("FlowCall")
    const graph = Graph.build(recursive, {
      input: "root",
      children: [
        { input: "left", children: [{ input: "leaf" }] },
        { input: "right" }
      ]
    })
    expect(Graph.nodes(graph).filter((node) => node.kind === "FlowCall")).toHaveLength(4)
  })

  it("rejects exhausted and widened bounds", () => {
    expect(() => Recursion.recurse({ child, fuel: 0, depth: 1, fanout: 1 })).toThrow(PatternError)
    expect(() =>
      Recursion.recurse({
        child,
        fuel: 3,
        depth: 2,
        fanout: 2,
        parent: { fuel: 2, depth: 2, fanout: 2 }
      })
    ).toThrow(PatternError)
    expect(() =>
      Graph.build(
        Recursion.recurse({ child, fuel: 3, depth: 3, fanout: 1 }),
        { input: "root", children: [{ input: "a" }, { input: "b" }] }
      )
    ).toThrow(PatternError)
    expect(() =>
      Graph.build(
        Recursion.recurse({ child, fuel: 2, depth: 3, fanout: 2 }),
        {
          input: "root",
          children: [{ input: "a", children: [{ input: "b" }] }]
        }
      )
    ).toThrow(PatternError)
  })

  it.each(["fuel", "depth", "fanout"])("validates the parent %s before comparing bounds", (field) => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const parent = { fuel: 4, depth: 4, fanout: 4, [field]: value }
      expect(() => Recursion.recurse({ child, fuel: 1, depth: 1, fanout: 1, parent })).toThrow(PatternError)
    }
    const parent = { fuel: 1, depth: 1, fanout: 1, [field]: 0 }
    expect(() => Recursion.recurse({ child, fuel: 1, depth: 1, fanout: 1, parent })).toThrow("cannot widen")
  })

  it("shares the fuel budget across sibling branches", () => {
    const recursive = Recursion.recurse({ child, fuel: 3, depth: 2, fanout: 2 })
    const tree = {
      input: "root",
      children: [{ input: "left" }, { input: "right" }]
    }

    expect(Graph.nodes(Graph.build(recursive, tree)).filter((node) => node.kind === "FlowCall")).toHaveLength(3)
    expect(() => Graph.build(Recursion.recurse({ child, fuel: 2, depth: 2, fanout: 2 }), tree)).toThrow(PatternError)
  })

  it("requires literal child branches and lists but permits symbolic leaf payloads", () => {
    const recursive = Recursion.recurse({ child, fuel: 4, depth: 3, fanout: 2 })
    const composed = (children: (value: unknown) => unknown) =>
      Flow.make({
        input: Schema.Unknown,
        output: Schema.Unknown,
        body: (input) =>
          Node.andThen(Node.succeed(input), (value) => recursive({ input: "root", children: children(value) }))
      })
    const tree = { input: "child", children: [{ input: "grandchild" }] }
    expect(() => Graph.build(composed((value) => [value]), tree)).toThrow("literal tree")
    expect(() => Graph.build(composed((value) => value), [tree])).toThrow("literal tree")
    const graph = Graph.build(composed((value) => [{ input: value }]), "leaf")
    expect(Graph.nodes(graph).filter((node) => node.kind === "FlowCall")).toHaveLength(3)
  })

  it("refuses a symbolic tree instead of silently planning one leaf", () => {
    const recursive = Recursion.recurse({ child, fuel: 4, depth: 3, fanout: 2 })
    const composed = Flow.make({
      input: Schema.Unknown,
      output: Schema.Unknown,
      body: (input) => Node.andThen(Node.succeed(input), (value) => recursive(value))
    })

    expect(() => Graph.build(composed, { input: "root" })).toThrow(
      "Recursion input must be a literal tree available while planning"
    )
  })
})
