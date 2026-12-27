import assert from "node:assert/strict"
import test from "node:test"
import { main, mismatches, readManifests, retarget } from "./set-release-version.mjs"

const workspaceNames = new Set(["@smthrs/kernel", "@smthrs/flows"])

const example = {
  name: "@smthrs/flows",
  version: "0.1.0",
  dependencies: {
    "@smthrs/kernel": "0.1.0",
    effect: "4.0.0-rc.108"
  },
  devDependencies: {
    "@smthrs/kernel": "workspace:*",
    vitest: "4.1.9"
  }
}

test("main rejects a missing version in write and check modes", () => {
  assert.throws(() => main([]), /usage: node scripts/)
  assert.throws(() => main(["--check"]), /usage: node scripts/)
})

test("main asks for the bare version when checking a tag", () => {
  assert.throws(() => main(["--check", "v1.2.3"]), /pass the version, not the tag: 1\.2\.3/)
})

test("retarget moves the version and the exact workspace ranges together", () => {
  assert.deepEqual(retarget(example, "0.1.0-next.0", workspaceNames), {
    name: "@smthrs/flows",
    version: "0.1.0-next.0",
    dependencies: {
      "@smthrs/kernel": "0.1.0-next.0",
      effect: "4.0.0-rc.108"
    },
    devDependencies: {
      // A protocol range carries no version, so it cannot drift.
      "@smthrs/kernel": "workspace:*",
      vitest: "4.1.9"
    }
  })
  assert.equal(example.version, "0.1.0")
})

test("retarget leaves third-party ranges alone", () => {
  const retargeted = retarget(example, "9.9.9", new Set())
  assert.equal(retargeted.dependencies["@smthrs/kernel"], "0.1.0")
  assert.equal(retargeted.version, "9.9.9")
})

test("retarget preserves private versions while updating exact workspace ranges", () => {
  const privateManifest = { ...example, private: true, version: "0.0.0" }
  const retargeted = retarget(privateManifest, "0.1.0-next.0", workspaceNames)
  assert.equal(retargeted.version, "0.0.0")
  assert.equal(retargeted.dependencies["@smthrs/kernel"], "0.1.0-next.0")
})

test("mismatches names the version and every stale internal range", () => {
  const entries = [
    { directory: "packages/flows", manifest: example },
    {
      directory: "packages/kernel",
      manifest: { name: "@smthrs/kernel", version: "0.1.0-next.0" }
    }
  ]

  assert.deepEqual(mismatches(entries, "0.1.0-next.0"), [
    "packages/flows: version is 0.1.0, expected 0.1.0-next.0",
    "packages/flows: dependencies.@smthrs/kernel is 0.1.0, expected 0.1.0-next.0"
  ])
  assert.deepEqual(mismatches(entries.slice(1), "0.1.0-next.0"), [])
})

test("this workspace is internally coherent at its current version", () => {
  const entries = readManifests()
  const version = entries.find(({ directory }) => directory === "packages/flows").manifest.version

  assert.deepEqual(mismatches(entries, version), [])
})

test("workspace discovery follows every pnpm-workspace package glob", () => {
  const directories = new Set(readManifests().map(({ directory }) => directory))
  assert.equal(directories.has("packages/build/infra"), true)
  assert.equal(directories.has("examples"), true)
  assert.equal(directories.has("apps/server"), true)
  assert.equal(directories.has("apps/shared"), true)
  assert.equal(directories.has("apps/tui"), true)
  assert.equal(directories.has("apps/ui"), true)
})

test("retarget clears every mismatch across peer, optional, and private manifests", () => {
  const version = "0.1.0-next.0"
  const entries = [
    {
      directory: "packages/flows",
      manifest: {
        name: "@smthrs/flows",
        version,
        peerDependencies: { "@smthrs/kernel": "0.1.0", effect: "4.0.0-rc.108" },
        optionalDependencies: { "@smthrs/kernel": "0.1.0" }
      }
    },
    {
      directory: "packages/kernel",
      manifest: {
        name: "@smthrs/kernel",
        private: true,
        version: "0.0.0",
        devDependencies: { "@smthrs/flows": "0.1.0" },
        peerDependencies: { "@smthrs/flows": "catalog:" }
      }
    }
  ]

  assert.deepEqual(mismatches(entries, version), [
    "packages/flows: peerDependencies.@smthrs/kernel is 0.1.0, expected 0.1.0-next.0",
    "packages/flows: optionalDependencies.@smthrs/kernel is 0.1.0, expected 0.1.0-next.0",
    // The private version is not drift, but its stale range still is.
    "packages/kernel: devDependencies.@smthrs/flows is 0.1.0, expected 0.1.0-next.0"
  ])

  const retargeted = entries.map(({ directory, manifest }) => ({
    directory,
    manifest: retarget(manifest, version, workspaceNames)
  }))
  assert.deepEqual(mismatches(retargeted, version), [])
  assert.equal(retargeted[0].manifest.peerDependencies.effect, "4.0.0-rc.108")
  assert.equal(retargeted[1].manifest.version, "0.0.0")
  assert.equal(retargeted[1].manifest.peerDependencies["@smthrs/flows"], "catalog:")
})
