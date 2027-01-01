import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"

const root = resolve(import.meta.dirname, "..")
const name = "@smthrs/flows"
const runtimes = ["NodeRuntime", "CloudflareRuntime"]
const entries = ["", ...runtimes, "package.json"]
const specifier = (path: string) => path === "" ? name : `${name}/${path}`

// All 3 + 9 + 27 paths of depth one through three. Include both exclusions
// together, as well as "internal" and "index" in positions where they are legal.
const segments = ["api", "internal", "index"]
const pairs = segments.flatMap((a) => segments.map((b) => `${a}/${b}`))
const paths = [...segments, ...pairs, ...pairs.flatMap((pair) => segments.map((c) => `${pair}/${c}`))]

const excluded = (path: string) => path.startsWith("internal/") || path.endsWith("/index")
const blocked = "ERR_PACKAGE_PATH_NOT_EXPORTED"

const target = (path: string, directory: string, extension: string) => {
  if (path === "package.json") return path
  if (excluded(path)) return blocked
  return `${directory}/${path || "index"}${extension}`
}

// Run Node's own resolver in the package scope. Vitest's import transformations
// and the test runner's conditions must not choose the branch for the consumer.
const probe = `
  import { createRequire } from "node:module"
  import { relative, sep } from "node:path"
  import { fileURLToPath } from "node:url"
  const require = createRequire(import.meta.url)
  const lookup = (resolve) => {
    try { return relative(process.cwd(), resolve()).split(sep).join("/") }
    catch (error) { return error.code }
  }
  console.log(JSON.stringify(JSON.parse(process.argv[1]).map((name) => [
    lookup(() => fileURLToPath(import.meta.resolve(name))),
    lookup(() => require.resolve(name))
  ])))
`

describe("runtime subpath resolution", () => {
  it("resolves real workspace entries and refuses private paths before filesystem lookup", () => {
    const require = createRequire(import.meta.url)
    for (const path of entries) {
      expect(require.resolve(specifier(path))).toBe(join(root, target(path, "src", ".ts")))
    }
    for (const path of paths.filter(excluded)) {
      expect(() => require.resolve(specifier(path)), path).toThrow(expect.objectContaining({ code: blocked }))
    }
  })

  it("keeps public and private subpaths consistent across published import, require and types conditions", () => {
    const directory = mkdtempSync(join(tmpdir(), "flows-exports-"))
    try {
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({ name: manifest.name, exports: manifest.publishConfig.exports })
      )
      const requests = [...entries, ...paths]
      // Even private modules exist in this fixture. A missing file must never
      // be mistaken for an export map deliberately refusing the subpath.
      for (const path of [...runtimes, ...paths]) {
        for (const file of [`dist/cjs/${path}.js`, `dist/esm/${path}.js`, `dist/esm/${path}.d.ts`]) {
          mkdirSync(join(directory, dirname(file)), { recursive: true })
          writeFileSync(join(directory, file), "")
        }
      }
      for (const types of [false, true]) {
        const flags = types ? ["--conditions=types"] : []
        const output = execFileSync(process.execPath, [
          ...flags,
          "--input-type=module",
          "-e",
          probe,
          JSON.stringify(requests.map(specifier))
        ], { cwd: directory, encoding: "utf8" })
        const results: Array<[string, string]> = JSON.parse(output)
        for (const [index, path] of requests.entries()) {
          const declaration = target(path, "dist/esm", ".d.ts")
          const expected = types
            ? [declaration, declaration]
            : [target(path, "dist/esm", ".js"), target(path, "dist/cjs", ".js")]
          expect(results[index], `${specifier(path)} (types=${types})`).toEqual(expected)
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
