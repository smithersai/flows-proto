import { Effect, FileSystem } from "effect"
import { describe, expect, it } from "vitest"
import * as ApplyPatch from "../src/ApplyPatch.ts"
import * as Edit from "../src/Edit.ts"
import { layer } from "./TestLayers.ts"

const path = "/a.txt"
const patch = (move = "") =>
  ApplyPatch.run({
    input: `*** Begin Patch\n*** Update File: ${path}\n${move}@@\n-before\n+after\n*** End Patch`
  })

describe("text file round trips", () => {
  for (const operation of ["edit", "patch"]) {
    it(`preserves the leading UTF-8 marker through a first-line ${operation}`, async () => {
      await Effect.runPromise(
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          if (operation === "edit") yield* Edit.run({ path, oldString: "before", newString: "after" })
          else yield* patch()
          expect(yield* fs.readFile(path)).toEqual(new TextEncoder().encode("\uFEFFafter\nnext\n"))
        }).pipe(Effect.provide(layer({ files: { [path]: "\uFEFFbefore\nnext\n" } })))
      )
    })

    it(`leaves invalid UTF-8 unchanged on ${operation}`, async () => {
      await Effect.runPromise(
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const original = Uint8Array.of(...new TextEncoder().encode("before\n"), 0xe9, 10)
          yield* fs.writeFile(path, original)
          const error = operation === "edit"
            ? yield* Effect.flip(Edit.run({ path, oldString: "before", newString: "after" }))
            : yield* Effect.flip(patch())
          expect(error.code).toBe("binary_file")
          expect(yield* fs.readFile(path)).toEqual(original)
        }).pipe(Effect.provide(layer()))
      )
    })
  }

  it("does not unlink an update moved to another spelling of the same path", () =>
    Effect.runPromise(
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        yield* patch("*** Move to: /./a.txt\n")
        expect(yield* fs.readFileString(path)).toBe("after\n")
      }).pipe(Effect.provide(layer({ files: { [path]: "before\n" } })))
    ))
})
