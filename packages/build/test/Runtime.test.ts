import { NodeServices } from "@effect/platform-node"
import * as Effect from "effect/Effect"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { describe, expect, it } from "vitest"
import * as Runtime from "../src/Runtime.ts"
import { fixtureServices, writeFixture } from "./NodeFixture.ts"

const platform = { os: "linux", arch: "x64", libc: null }

const withFixture = async <A>(use: (root: string) => Promise<A>): Promise<A> => {
  const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-runtime-")))
  try {
    return await use(root)
  } finally {
    await Fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

describe("Runtime.satisfies", () => {
  const operators = ["", "=", "<", "<=", ">", ">="] as const

  it("agrees with fixed-width base-11 ordering for every pair of one to four components from {0, 2, 10}", () => {
    // Each component fits in one base-11 digit. Missing low digits contribute
    // zero, so the rank models padding without parsing or comparing strings.
    const versions: Array<{ text: string; rank: number }> = []
    let tuples: Array<Array<number>> = [[]]
    for (let length = 1; length <= 4; length += 1) {
      tuples = tuples.flatMap((prefix) => [0, 2, 10].map((part) => [...prefix, part]))
      for (const tuple of tuples) {
        const [a = 0, b = 0, c = 0, d = 0] = tuple
        versions.push({ text: tuple.join("."), rank: a * 11 ** 3 + b * 11 ** 2 + c * 11 + d })
      }
    }

    expect(new Set(versions.map(({ text }) => text)).size).toBe(120)
    for (const { text: bound, rank: b } of versions) {
      for (const { text: version, rank: v } of versions) {
        const results = Object.fromEntries(operators.map((op) => [op, Runtime.satisfies(op + bound, version)]))
        expect(results, `version ${version}, bound ${bound}`).toEqual({
          "": v === b,
          "=": v === b,
          "<": v < b,
          "<=": v <= b,
          ">": v > b,
          ">=": v >= b
        })
      }
    }
  })

  it("rejects malformed components on either side even when an earlier component decides the order", () => {
    for (const part of ["", "2e1", "0x10", "1 2", "v2", "2x", "9007199254740992"]) {
      const invalid = `2.${part}.0`
      for (const op of operators) {
        expect(Runtime.satisfies(op + invalid, "10"), `bound ${op}${invalid}`).toBe("unsupported_requirement")
        expect(Runtime.satisfies(op + "10", invalid), `version ${invalid} against ${op}10`).toBe(
          "unsupported_requirement"
        )
      }
    }
  })

  it("accepts an exact version and rejects any other", () => {
    expect(Runtime.satisfies("24.9.0", "24.9.0")).toBe(true)
    expect(Runtime.satisfies("=24.9.0", "24.9.0")).toBe(true)
    expect(Runtime.satisfies("24.9.0", "24.9.1")).toBe(false)
    expect(Runtime.satisfies("24.9.0", "24.10.0")).toBe(false)
  })

  it("compares each comparator form", () => {
    expect(Runtime.satisfies(">=22.19.0", "24.9.0")).toBe(true)
    expect(Runtime.satisfies(">=22.19.0", "22.19.0")).toBe(true)
    expect(Runtime.satisfies(">=22.19.0", "22.18.9")).toBe(false)
    expect(Runtime.satisfies(">22", "24.0.0")).toBe(true)
    expect(Runtime.satisfies(">22", "22.0.0")).toBe(false)
    expect(Runtime.satisfies("<=24", "24.0.0")).toBe(true)
    expect(Runtime.satisfies("<=24", "24.0.1")).toBe(false)
    expect(Runtime.satisfies("<25", "24.9.0")).toBe(true)
    expect(Runtime.satisfies("<25", "25.0.0")).toBe(false)
  })

  it("treats a shorter version as zero-padded", () => {
    expect(Runtime.satisfies(">=22", "22.0.0")).toBe(true)
    expect(Runtime.satisfies("22", "22.0.0")).toBe(true)
    expect(Runtime.satisfies("22.0", "22.0.0")).toBe(true)
  })

  it("drops a prerelease suffix rather than guessing its precedence", () => {
    expect(Runtime.satisfies("1.3.0", "1.3.0-canary.2")).toBe(true)
    expect(Runtime.satisfies(">=1.3.0", "1.3.0+build.7")).toBe(true)
  })

  it.each([
    ">=1.2.3-beta <2.0.0",
    ">=1.2.3+build.7<2.0.0",
    "1.2.3-beta.1+build.7 || 2.0.0",
    "1.2.3+build.7||2.0.0",
    "1.2.3-beta - 2.0.0"
  ])("rejects a range or union following a suffix: %s", async (requirement) => {
    const version = "2.0.0"
    expect(Runtime.satisfies(requirement, version)).toBe("unsupported_requirement")
    const service = Runtime.makeNoop("node", { requirement, version, platform })
    await expect(Effect.runPromise(service.verify)).rejects.toMatchObject({ code: "unsupported_requirement" })
  })

  it("ignores valid prerelease and build identifiers on a single bound", () => {
    expect(Runtime.satisfies(" >= v1.2.3-rc-1.0+linux-x64.42 ", "1.2.3")).toBe(true)
    expect(Runtime.satisfies(">1.2.3+build.7", "1.2.3-beta.2")).toBe(false)
  })

  it("accepts a leading v on either side", () => {
    expect(Runtime.satisfies("24.9.0", "v24.9.0")).toBe(true)
    expect(Runtime.satisfies("v24.9.0", "24.9.0")).toBe(true)
  })

  it("keeps opposite comparator pairs complementary across numeric versions", () => {
    const bounds = ["0", "1.3", "22.19.0", "24.9.0"]
    const versions = ["0", "1.3.0", "1.3.1", "22.18.9", "22.19.0", "24.9.0", "25"]
    for (const bound of bounds) {
      for (const version of versions) {
        expect(Runtime.satisfies(`>=${bound}`, version)).toBe(
          !Runtime.satisfies(`<${bound}`, version)
        )
        expect(Runtime.satisfies(`>${bound}`, version)).toBe(
          !Runtime.satisfies(`<=${bound}`, version)
        )
      }
    }
  })

  it("reports an unsupported requirement rather than passing it", () => {
    expect(Runtime.satisfies("^24.0.0", "24.9.0")).toBe("unsupported_requirement")
    expect(Runtime.satisfies("~24.9", "24.9.0")).toBe("unsupported_requirement")
    expect(Runtime.satisfies(">=22 <25", "24.9.0")).toBe("unsupported_requirement")
    expect(Runtime.satisfies("latest", "24.9.0")).toBe("unsupported_requirement")
    expect(Runtime.satisfies("", "24.9.0")).toBe("unsupported_requirement")
    expect(Runtime.satisfies("24.9.0", "not-a-version")).toBe("unsupported_requirement")
  })
})

describe("Runtime.makeNoop", () => {
  it("preserves the measured spelling and distinguishes a strict mismatch from numeric overflow", async () => {
    const verify = (requirement: string, version: string) =>
      Effect.runPromise(Runtime.makeNoop("bun", { requirement, version, platform }).verify)

    const measured = "v1.9007199254740991.0-canary.2+build.4"
    expect(await verify(" >= v1.9007199254740991 ", measured)).toBe(measured)
    await expect(verify(">1.9007199254740991", measured)).rejects.toMatchObject({ code: "unsatisfied" })
    await expect(verify(">=1.9007199254740992", measured)).rejects.toMatchObject({ code: "unsupported_requirement" })
    await expect(verify(">=1", "1.9007199254740992")).rejects.toMatchObject({ code: "unsupported_requirement" })
  })

  it("reports the declaration and the fixed version without spawning", async () => {
    const service = Runtime.makeNoop("node", { requirement: ">=22.19.0", version: "24.9.0", platform })
    expect(service.name).toBe("node")
    expect(service.executable).toBe("node")
    expect(service.requirement).toBe(">=22.19.0")
    expect(service.platform).toEqual(platform)
    expect(await Effect.runPromise(service.version)).toBe("24.9.0")
    expect(await Effect.runPromise(service.verify)).toBe("24.9.0")
  })

  it("honours an executable override", () => {
    const service = Runtime.makeNoop("bun", {
      requirement: "1.3.0",
      version: "1.3.0",
      platform,
      executable: "/opt/bun/bin/bun"
    })
    expect(service.executable).toBe("/opt/bun/bin/bun")
  })

  it("refuses a host that does not satisfy the declaration", async () => {
    const service = Runtime.makeNoop("node", { requirement: ">=24.0.0", version: "22.19.0", platform })
    await expect(Effect.runPromise(service.verify)).rejects.toThrow(
      /this host runs node 22\.19\.0, and the workspace declares >=24\.0\.0/
    )
  })

  it("distinguishes unsupported syntax from a version mismatch", async () => {
    for (const requirement of ["^24.0.0", "~24.9", ">=22 <25", "latest", ""]) {
      const service = Runtime.makeNoop("node", { requirement, version: "24.9.0", platform })
      const error = await Effect.runPromise(Effect.flip(service.verify))
      expect(error.code).toBe("unsupported_requirement")
    }
    const older = Runtime.makeNoop("node", { requirement: ">=25", version: "24.9.0", platform })
    expect((await Effect.runPromise(Effect.flip(older.verify))).code).toBe("unsatisfied")
  })

  it("provides itself as a layer", async () => {
    const layer = Runtime.layerNoop("bun", { requirement: "1.3.0", version: "1.3.0", platform })
    const name = await Effect.runPromise(
      Effect.gen(function*() {
        const runtime = yield* Runtime.Runtime
        return runtime.name
      }).pipe(Effect.provide(layer))
    )
    expect(name).toBe("bun")
  })
})

describe("Runtime measurement", () => {
  it("rechecks the first version token and exit status on every verification of the same service", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "changing-node.mjs")
      const writeProbe = (output: string, status = 0) =>
        writeFixture(executable, `process.stdout.write(${JSON.stringify(output)})\nprocess.exitCode = ${status}\n`)
      await writeProbe("v22.0.0\n")
      const service = await Effect.runPromise(
        Runtime.make("node", { requirement: ">=22", platform, executable }).pipe(
          Effect.provide(fixtureServices(executable))
        )
      )
      const verify = () => Effect.runPromise(service.verify)
      expect(await verify()).toBe("22.0.0")

      await writeProbe("v24.1.0\n", 7)
      await expect(verify()).rejects.toMatchObject({
        code: "probe_failed",
        message: expect.stringContaining("status 7")
      })

      await writeProbe("unknown\nv24.1.0\n")
      await expect(verify()).rejects.toMatchObject({
        code: "probe_failed",
        message: expect.stringContaining("no version")
      })

      await writeProbe("node v21.9.0 engine 24.1.0\n")
      await expect(verify()).rejects.toMatchObject({ code: "unsatisfied", message: expect.stringContaining("21.9.0") })

      await writeProbe("node\tv24.1.0\r\n")
      expect(await verify()).toBe("24.1.0")
    })
  })

  it("measures the running Node binary through the unmodified host", async () => {
    const service = await Effect.runPromise(
      Runtime.make("node", { requirement: process.versions.node, executable: process.execPath, platform }).pipe(
        Effect.provide(NodeServices.layer)
      )
    )
    expect(await Effect.runPromise(service.verify)).toBe(process.versions.node)
  })

  it("measures a version and holds the host to the declaration", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "fake-node.mjs")
      await writeFixture(executable, "process.stdout.write(\"v24.9.0\\n\")")
      const service = await Effect.runPromise(
        Runtime.make("node", { requirement: ">=22.19.0", platform, executable }).pipe(
          Effect.provide(fixtureServices(executable))
        )
      )
      expect(await Effect.runPromise(service.version)).toBe("24.9.0")
      expect(await Effect.runPromise(service.verify)).toBe("24.9.0")
    })
  })

  it("reads the first version-shaped token on the first line", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "chatty-bun.mjs")
      await writeFixture(
        executable,
        "process.stdout.write(\"bun 1.3.0 (stable)\\nwebkit 1.2\\ntypescript 5.6\\n\")"
      )
      const service = await Effect.runPromise(
        Runtime.make("bun", { requirement: "1.3.0", platform, executable }).pipe(
          Effect.provide(fixtureServices(executable))
        )
      )
      expect(await Effect.runPromise(service.version)).toBe("1.3.0")
    })
  })

  it("refuses a measured version the declaration excludes", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "old-node.mjs")
      await writeFixture(executable, "process.stdout.write(\"v20.11.0\\n\")")
      const service = await Effect.runPromise(
        Runtime.make("node", { requirement: ">=22.19.0", platform, executable }).pipe(
          Effect.provide(fixtureServices(executable))
        )
      )
      await expect(Effect.runPromise(service.verify)).rejects.toThrow(
        /this host runs node 20\.11\.0, and the workspace declares >=22\.19\.0/
      )
    })
  })

  it("reports an unsupported requirement against the measured version", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "fake-node.mjs")
      await writeFixture(executable, "process.stdout.write(\"v24.9.0\\n\")")
      const service = await Effect.runPromise(
        Runtime.make("node", { requirement: "^24.0.0", platform, executable }).pipe(
          Effect.provide(fixtureServices(executable))
        )
      )
      await expect(Effect.runPromise(service.verify)).rejects.toThrow(
        /is not an exact version or a single comparator/
      )
    })
  })

  it("fails when the probe prints no version", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "silent.mjs")
      await writeFixture(executable, "process.stdout.write(\"no idea\\n\")")
      const service = await Effect.runPromise(
        Runtime.make("node", { requirement: "24.9.0", platform, executable }).pipe(
          Effect.provide(fixtureServices(executable))
        )
      )
      await expect(Effect.runPromise(service.version)).rejects.toThrow(/printed no version/)
    })
  })

  it("fails when the probe exits non-zero", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "broken.mjs")
      await writeFixture(executable, "process.exit(3)")
      const service = await Effect.runPromise(
        Runtime.make("node", { requirement: "24.9.0", platform, executable }).pipe(
          Effect.provide(fixtureServices(executable))
        )
      )
      await expect(Effect.runPromise(service.version)).rejects.toThrow(/exited with status 3/)
    })
  })

  it("fails when the executable does not exist", async () => {
    await withFixture(async (root) => {
      const service = await Effect.runPromise(
        Runtime.make("node", {
          requirement: "24.9.0",
          platform,
          executable: NodePath.join(root, "absent")
        }).pipe(Effect.provide(NodeServices.layer))
      )
      await expect(Effect.runPromise(service.version)).rejects.toThrow(/failed/)
    })
  })

  it("builds each runtime layer", async () => {
    await withFixture(async (root) => {
      const executable = NodePath.join(root, "fake.mjs")
      await writeFixture(executable, "process.stdout.write(\"1.3.0\\n\")")
      for (
        const [name, layer] of [
          ["node", Runtime.layerNode({ requirement: "1.3.0", platform, executable })],
          ["bun", Runtime.layerBun({ requirement: "1.3.0", platform, executable })]
        ] as const
      ) {
        const measured = await Effect.runPromise(
          Effect.gen(function*() {
            const runtime = yield* Runtime.Runtime
            expect(runtime.name).toBe(name)
            return yield* runtime.verify
          }).pipe(Effect.provide(layer), Effect.provide(fixtureServices(executable)))
        )
        expect(measured).toBe("1.3.0")
      }
    })
  })
})
