import { execFileSync } from "node:child_process"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const sourcePath = join("test", "fixtures", "load", "hash#path", "flow.mjs")

// Vitest rewrites dynamic imports and resolves them through Vite, which has its
// own handling of `#`. A plain Node process exercises the specifier semantics
// consumers get; the supported Node versions strip types without a flag.
const script = `
import { Effect } from "effect"
import * as Route from "./src/Route.ts"
const route = { name: "review", kind: "module", sourcePath: process.argv[1] }
const error = await Effect.runPromise(Effect.flip(Route.load(route)))
console.log(error.description)
`

const loadFailure = (path: string): string =>
  execFileSync(process.execPath, ["--input-type=module", "-e", script, path], {
    cwd: packageRoot,
    encoding: "utf8"
  }).trim()

describe("Route", () => {
  it.each([
    ["absolute", resolve(packageRoot, sourcePath)],
    ["relative", sourcePath]
  ])("loads a module containing URL syntax in its %s path", (_kind, path) => {
    // The fixture exports no flow, so this failure is only reachable once the import succeeded.
    expect(loadFailure(path)).toBe("Module for \"review\" does not default-export a flow")
  })
})
