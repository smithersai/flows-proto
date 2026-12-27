import * as TestHost from "@smthrs/kernel/test/TestHost"
import { Effect, FileSystem, Layer, PlatformError } from "effect"
import { describe, expect, it } from "vitest"
import * as HostSuite from "../../src/HostSuite.ts"

const profile: HostSuite.HostProfile = {
  fileSystem: { supported: true },
  path: { supported: true },
  shell: { supported: true },
  jj: { supported: false, code: "not_installed" },
  httpTransport: { supported: false, code: "TransportError" },
  clock: { supported: true },
  random: { supported: true }
}

describe("TestHost HostSuite", () => {
  for (const testCase of HostSuite.hostSuite(TestHost.TestHost, profile)) {
    it(testCase.name, () => Effect.runPromise(testCase.run))
  }
})

describe("HostSuite scratch ownership", () => {
  const fileSystemScratchPath = "synthetic-probe"
  const runProbe = (bundle: HostSuite.HostBundle) => {
    const cases = HostSuite.hostSuite(bundle, { ...profile, fileSystemScratchPath })
    return Effect.runPromiseExit(cases.find((item) => item.name === "FileSystem round-trips")!.run)
  }

  it("leaves an existing in-memory file untouched even if the host ignores exclusive flags", async () => {
    const bundle = TestHost.layer({ files: { [fileSystemScratchPath]: "original" } })
    const exit = await runProbe(bundle)
    const contents = await Effect.runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(fileSystemScratchPath)).pipe(
        Effect.provide(bundle)
      )
    )
    expect(contents).toBe("original")
    expect(exit._tag).toBe("Failure")
  })

  it.each(["rejected", "mismatch", "success"] as const)("cleans up only an acquired file on %s", async (scenario) => {
    const calls: Array<string> = []
    const fs = FileSystem.makeNoop({
      exists: () => Effect.succeed(false),
      writeFile: (_, __, options) =>
        Effect.suspend(() => {
          calls.push(`write:${options?.flag}`)
          return scenario === "rejected"
            ? Effect.fail(
              PlatformError.systemError({ _tag: "AlreadyExists", module: "FileSystem", method: "writeFile" })
            )
            : Effect.void
        }),
      readFile: () => Effect.succeed(new TextEncoder().encode(scenario === "success" ? "host-suite" : "unexpected")),
      remove: (path) =>
        Effect.sync(() => {
          calls.push(`remove:${path}`)
        })
    })
    const bundle = Layer.merge(TestHost.TestHost, Layer.succeed(FileSystem.FileSystem)(fs))
    const exit = await runProbe(bundle)
    expect(exit._tag).toBe(scenario === "success" ? "Success" : "Failure")
    expect(calls).toEqual(scenario === "rejected" ? ["write:wx"] : ["write:wx", `remove:${fileSystemScratchPath}`])
  })
})
