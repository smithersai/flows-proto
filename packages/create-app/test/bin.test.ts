/**
 * The bin as a consumer runs it: a separate Node process. An installed copy sits
 * under `node_modules`, where Node refuses to strip types, so that case needs a
 * real `node_modules` path rather than this workspace's symlinks.
 */
import { afterEach, describe, expect, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const sourceBin = join(packageRoot, "bin/routes.mjs")
const scratch: Array<string> = []

afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true })
})

const workspace = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "smthrs-bin-"))
  scratch.push(root)
  for (const [path, contents] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, contents)
  }
  return root
}

// The timeout turns a router that never terminates into a failed assertion
// instead of a hung test worker.
const run = (bin: string, args: ReadonlyArray<string>, cwd: string) =>
  spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", timeout: 10_000 })

describe("smthrs-routes", () => {
  it("runs from an installed package", () => {
    const root = workspace({ "site/page.tsx": "" })
    const installed = join(root, "node_modules/@smthrs/create-app")
    mkdirSync(join(installed, "dist/esm"), { recursive: true })
    for (const entry of ["bin", "src", "package.json"]) {
      cpSync(join(packageRoot, entry), join(installed, entry), { recursive: true })
    }
    for (const name of ["app", "router"]) {
      const source = readFileSync(join(packageRoot, `src/${name}.ts`), "utf8")
      writeFileSync(join(installed, `dist/esm/${name}.js`), stripTypeScriptTypes(source))
    }
    const bin = join(installed, "bin/routes.mjs")
    const result = run(bin, ["--app", "site"], root)
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(join(root, "routes.ui.gen.ts"), "utf8")).toContain("site/page.tsx")
    expect(run(bin, ["--app", "site", "--check"], root).status).toBe(0)
  })

  const missingAgent = {
    "my-app/SANDBOX.ts": "export const Sandbox = {}\n",
    "my-app/TOOLS.ts": "export const Tools = {}\n",
    "my-app/flows/chat/flow.ts": "export const Flow = {}\n"
  }

  it("reports a missing layer for a dot-relative root", () => {
    const result = run(sourceBin, ["--root", "./my-app"], workspace(missingAgent))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("no AGENT.ts found for flows/chat")
  })

  it("reports a missing layer for an absolute root with a trailing slash", () => {
    const cwd = workspace(missingAgent)
    const result = run(sourceBin, ["--root", `${join(cwd, "my-app")}/`], cwd)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("no AGENT.ts found for flows/chat")
  })
})
