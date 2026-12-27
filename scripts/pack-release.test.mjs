import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  dependencyOrder,
  packResultFilename,
  publicationManifest,
  readWorkspaceManifests,
  releaseGroup,
  workspaceDependencies,
  workspaces
} from "./pack-release.mjs"
import { parseWorkflow } from "./release-rehearsal.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workflow = (name) => readFileSync(join(repoRoot, ".github", "workflows", name), "utf8")

// Only commands in run steps count. A comment or a step name can mention a
// gate even after someone removes the command that actually runs it.
const commands = (steps) => steps
  .flatMap((step) => step.run?.split("\n") ?? [])
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"))

test("publicationManifest replaces source exports without mutating the input", () => {
  const manifest = {
    name: "@smthrs/example",
    exports: {
      ".": "./src/index.ts"
    },
    publishConfig: {
      access: "public",
      provenance: true,
      exports: {
        ".": {
          types: "./dist/esm/index.d.ts",
          import: "./dist/esm/index.js",
          require: "./dist/cjs/index.js"
        }
      }
    }
  }

  assert.deepEqual(publicationManifest(manifest), {
    name: "@smthrs/example",
    exports: {
      ".": {
        types: "./dist/esm/index.d.ts",
        import: "./dist/esm/index.js",
        require: "./dist/cjs/index.js"
      }
    },
    publishConfig: {
      access: "public",
      provenance: true
    }
  })
  assert.equal(manifest.exports["."], "./src/index.ts")
  assert.ok("exports" in manifest.publishConfig)
})

test("packResultFilename makes pnpm's absolute pack result portable", () => {
  assert.equal(
    packResultFilename(
      { filename: "/tmp/release/smthrs-example-0.1.0.tgz" },
      "@smthrs/example"
    ),
    "smthrs-example-0.1.0.tgz"
  )
  assert.throws(
    () => packResultFilename({}, "@smthrs/example"),
    /pnpm pack returned no filename/
  )
})

test("publicationManifest rejects a package without publication exports", () => {
  assert.throws(
    () => publicationManifest({ name: "@smthrs/example", publishConfig: { access: "public" } }),
    /publishConfig\.exports/
  )
})

test("workspaces covers every non-private engine package under packages/", () => {
  // Recomputed here rather than imported, so a change to the derivation in
  // pack-release.mjs has to agree with an independent reading of packages/.
  const packagesRoot = join(repoRoot, "packages")
  const manifests = readdirSync(packagesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(packagesRoot, name, "package.json")))
    .map((name) => [name, JSON.parse(readFileSync(join(packagesRoot, name, "package.json"), "utf8"))])
  const published = manifests
    .filter(([, manifest]) => !manifest.private && manifest.smthrs?.group === "engine")
    .map(([name]) => name)

  assert.equal(releaseGroup, "engine")
  assert.deepEqual([...workspaces].sort(), published.sort())
  assert.ok(manifests.some(([, manifest]) => !manifest.private && manifest.smthrs?.group === "agent"))
  assert.ok(manifests.some(([, manifest]) => manifest.smthrs?.group === "tooling"))
})

test("pack-release lists workspace directories and package names in publication order", () => {
  const lines = (flag) => execFileSync(process.execPath, ["scripts/pack-release.mjs", flag], {
    cwd: repoRoot,
    encoding: "utf8"
  }).trim().split("\n")
  const manifests = readWorkspaceManifests()

  assert.deepEqual(lines("--list"), workspaces)
  assert.deepEqual(lines("--names"), workspaces.map((directory) => manifests.get(directory).name))
})

test("release order follows runtime and peer dependencies by package name, ignoring development and external edges", () => {
  const dependencies = workspaceDependencies(new Map([
    ["client", {
      name: "@smthrs/client",
      dependencies: { "@smthrs/lib": "0.1.0", "@smthrs/external": "0.1.0" },
      peerDependencies: { "@smthrs/host": "^0.1.0", "@smthrs/lib": "^0.1.0" },
      devDependencies: { "@smthrs/test": "0.1.0" }
    }],
    ["library", { name: "@smthrs/lib" }],
    ["platform", { name: "@smthrs/host" }],
    ["test", { name: "@smthrs/test" }]
  ]))

  assert.deepEqual(dependencies.get("client"), new Set(["library", "platform"]))
  assert.deepEqual(dependencyOrder(dependencies), ["library", "platform", "client", "test"])
})

test("pack-release order is a topological order of the workspace dependency graph", () => {
  const dependencies = workspaceDependencies(readWorkspaceManifests())
  const position = new Map(workspaces.map((name, index) => [name, index]))
  const unordered = []
  for (const [workspace, edges] of dependencies) {
    for (const edge of edges) {
      if (position.get(edge) > position.get(workspace)) unordered.push(`${workspace} -> ${edge}`)
    }
  }

  // @smthrs/kernel publishes kernel/test/TestHost, which imports
  // @smthrs/platform-browser, and platform-browser imports @smthrs/kernel
  // back. That cycle is the one edge publication order cannot respect. A
  // second entry here is a new cycle, and a new release-ordering hazard.
  assert.deepEqual(unordered.sort(), ["kernel -> platform-browser"])
})

test("release.yml publishes exactly the packed workspaces, in the packed order", () => {
  const release = workflow("release.yml")

  // The publish step reads the pack manifest, so the published set is the
  // packed set and the published order is the packed order by construction.
  assert.match(release, /manifest\.json/)
  assert.match(release, /entry\.name \+ " " \+ entry\.filename/)
  assert.deepEqual([...release.matchAll(/@smthrs\/[\w-]+/g)].map((match) => match[0]), [])
})

test("release runs the package and script gates before publication", () => {
  const ci = Object.values(parseWorkflow(workflow("ci.yml")).jobs).flatMap((job) => commands(job.steps))
  // CI now groups these gates under Smithers targets. Comparing only direct
  // pnpm/node commands used to pass with an empty list of CI gates.
  assert.ok(ci.some((line) => line.startsWith("pnpm exec smthrs ci '//packages/...'")))
  assert.ok(ci.includes("pnpm exec smthrs test '//scripts/...'"))

  const { steps } = parseWorkflow(workflow("release.yml")).jobs.publish
  const publish = steps.findIndex((step) => step.name === "Publish packages in dependency order")
  assert.ok(publish >= 0)
  const beforePublish = new Set(commands(steps.slice(0, publish)))
  const expected = [
    "pnpm run check",
    "pnpm test",
    "pnpm run lint",
    "pnpm run circular",
    "pnpm run browser",
    "pnpm --recursive --if-present run build",
    'node scripts/pack-release.mjs "$PACK_DIR"',
    'node scripts/smoke-release.mjs "$PACK_DIR"',
    "node --test scripts/pack-release.test.mjs",
    "node --test scripts/release-rehearsal.test.mjs",
    "node --test scripts/set-release-version.test.mjs",
    "node --test scripts/flows-backup.test.mjs",
    "node --test scripts/check-test-pins.test.mjs",
    ...ci.filter((line) => /^(?:pnpm (?:run |test\b)|node (?:--test )?scripts\/)/.test(line))
  ]
  assert.deepEqual(expected.filter((command) => !beforePublish.has(command)), [])
})

test("dependencyOrder is a topological order with an alphabetical tiebreak", () => {
  assert.deepEqual(
    dependencyOrder(new Map([["z", new Set()], ["a", new Set(["z"])], ["m", new Set()]])),
    ["m", "z", "a"]
  )
})

test("dependencyOrder enters a cycle at its alphabetically first member", () => {
  assert.deepEqual(
    dependencyOrder(new Map([
      ["b", new Set(["c"])],
      ["c", new Set(["b"])],
      ["a", new Set(["b", "c"])],
      ["d", new Set()]
    ])),
    ["d", "b", "c", "a"]
  )
})
