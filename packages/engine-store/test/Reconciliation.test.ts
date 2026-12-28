import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Reconciliation from "../src/Reconciliation.ts"

const decide = (
  paths: ReadonlyArray<string>,
  declaredBy: Readonly<Record<string, string>>,
  alsoDeviatedBy: ReadonlyArray<string> = []
) =>
  Reconciliation.makeDefault().onDeviation({
    nodeId: "build",
    keyDigest: "key",
    attempt: 1,
    paths,
    diffIdentity: "diff",
    declaredBy,
    alsoDeviatedBy
  })

describe("default deviation reconciliation", () => {
  it.effect("reorders when a single writer explains both paths", () =>
    Effect.gen(function*() {
      const verdict = yield* decide(["a", "b"], { a: "writer", b: "writer" })
      expect(verdict).toMatchObject({ _tag: "Reorder", dependsOn: ["writer"] })
    }))

  it.effect("prefers reorder over factoring out and keeps writers in first-seen order", () =>
    Effect.gen(function*() {
      const verdict = yield* decide(["c", "a", "b", "a"], { a: "copy", b: "zip", c: "zip" }, ["peer"])
      expect(verdict).toMatchObject({ _tag: "Reorder", dependsOn: ["zip", "copy"] })
    }))

  it.effect("requires another writer for every path", () =>
    Effect.gen(function*() {
      expect((yield* decide(["a", "b"], { a: "writer" }))._tag).toBe("Fail")
      expect((yield* decide(["a", "b"], { a: "writer", b: "build" }))._tag).toBe("Fail")
      expect((yield* decide([], {}))._tag).toBe("Fail")
    }))

  it.effect("counts only declared paths when a filename matches an inherited property", () =>
    Effect.gen(function*() {
      expect((yield* decide(["constructor"], {}))._tag).toBe("Fail")
      const verdict = yield* decide(["constructor"], { constructor: "writer" })
      expect(verdict).toMatchObject({ _tag: "Reorder", dependsOn: ["writer"] })
    }))

  it.effect("still factors out a shared deviation when a path is unexplained", () =>
    Effect.gen(function*() {
      const verdict = yield* decide(["a", "b"], { a: "writer" }, ["peer"])
      expect(verdict).toMatchObject({ _tag: "FactorOut", paths: ["a", "b"] })
    }))
})
