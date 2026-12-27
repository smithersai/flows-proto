import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import * as BrowserJj from "../src/browser/BrowserJj.ts"

it("rejects an empty workspace revision before accessing the browser backend", async () => {
  let accessed = false
  const jj = BrowserJj.make({
    wasm: new Uint8Array(),
    get fs(): never {
      accessed = true
      throw new Error("unexpected browser initialization")
    }
  })
  const error = await Effect.runPromise(Effect.flip(jj.workspaceAdd("lane", "/lane", "")))
  expect(error).toMatchObject({ code: "invalid_ref", message: "jj workspaceAdd: empty revision string" })
  expect(accessed).toBe(false)
})
