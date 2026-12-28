import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

test("every @smthrs package named in the README exists in the workspace", () => {
  const listing = execFileSync("pnpm", ["list", "--recursive", "--depth=-1", "--json"], {
    cwd: root,
    encoding: "utf8"
  })
  const names = JSON.parse(listing).map(({ name }) => name)
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  const references = [...new Set(readme.match(/@smthrs\/[a-z0-9*-]+/g))]
  assert.ok(references.length > 0, "README names no @smthrs packages")
  const missing = references.filter((reference) => {
    const pattern = new RegExp(`^${reference.replaceAll("*", ".*")}$`)
    return !names.some((name) => pattern.test(name))
  })
  assert.deepEqual(missing, [])
})
