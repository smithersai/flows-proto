/**
 * Check the publication exports in both TypeScript module formats.
 *
 * @since 0.1.0
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"

const root = resolve(import.meta.dirname, "..")
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc")

const run = (cwd: string, ...args: Array<string>) => {
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 25_000 })
  expect(result.status, result.error?.message ?? result.stdout + result.stderr).toBe(0)
}

const consumer = `
import { SuperviseRuntime, Sync } from "@smthrs/gateway"
import { makeNoop, type Service } from "@smthrs/gateway/SuperviseRuntime"
import { make } from "@smthrs/gateway/test/TestSuperviseRuntime"

const service: SuperviseRuntime.Service = makeNoop()
const runtime: Service = make().runtime
const scope: Sync.SyncProtocol.Scope = { _tag: "Workspace" }
const covers: typeof Sync.SyncProtocol.covers = Sync.SyncProtocol.covers
// @ts-expect-error A run scope requires a run ID.
const invalid: Sync.SyncProtocol.Scope = { _tag: "Run" }
// @ts-expect-error A scan requires a numeric timestamp.
service.scan("now")
`

it("checks published root and subpath declarations for ESM and CommonJS", () => {
  // A concurrent package build must retain ownership of the real dist.
  const fixture = mkdtempSync(join(root, ".package-test-"))
  try {
    const installed = join(fixture, "node_modules/@smthrs/gateway")
    mkdirSync(installed, { recursive: true })
    for (const entry of ["tsconfig.json", "src", "scripts"]) {
      cpSync(join(root, entry), join(installed, entry), { recursive: true })
    }
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ ...manifest, exports: manifest.publishConfig.exports })
    )
    // Give the consumer its own package scope so TypeScript cannot resolve
    // @smthrs/gateway as a self-reference to the workspace source exports.
    writeFileSync(join(fixture, "package.json"), JSON.stringify({ private: true }))
    run(installed, "scripts/build.mjs")

    writeFileSync(join(fixture, "consumer.mts"), consumer)
    writeFileSync(
      join(fixture, "consumer.cts"),
      consumer + `
import gateway = require("@smthrs/gateway")
const fromRequire: gateway.SuperviseRuntime.Service = gateway.SuperviseRuntime.makeNoop()
const fromSync: gateway.Sync.SyncProtocol.Scope = scope
const fromCovers: typeof covers = gateway.Sync.SyncProtocol.covers
`
    )
    // Node16 checks the CJS/ESM boundary even where NodeNext permits require(esm).
    // Sibling workspace packages still export .ts sources during this test.
    const compilerOptions = {
      module: "node16",
      target: "es2022",
      strict: true,
      types: ["node"],
      skipLibCheck: false,
      noEmit: true,
      allowImportingTsExtensions: true
    }
    const files = ["consumer.mts", "consumer.cts"]
    writeFileSync(join(fixture, "tsconfig.json"), JSON.stringify({ compilerOptions, files }))
    run(fixture, tsc, "-p", "tsconfig.json")
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}, 60_000)
