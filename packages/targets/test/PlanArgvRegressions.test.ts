import { beforeEach, describe, expect, it, vi } from "vitest"
import { BiomeCheck } from "../src/BiomeCheck.ts"
import { Clean } from "../src/Clean.ts"

interface Run {
  readonly cwd: string
  readonly argv: ReadonlyArray<string>
}

const planned = vi.hoisted(() => ({ runs: [] as Array<Run> }))

// Expose each definition's options so its plan-time body runs directly.
vi.mock("../src/Target.ts", async (importOriginal) => {
  const Node = await import("@smthrs/plan/Node")
  return {
    ...(await importOriginal<typeof import("../src/Target.ts")>()),
    make: (_id: string, definition: unknown) => definition,
    runTool: (run: Run) => {
      planned.runs.push(run)
      return Node.succeed(null)
    }
  }
})

vi.mock("../src/PackageManager.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/PackageManager.ts")>()),
  exec: (_manager: unknown, argv: ReadonlyArray<string>) => argv
}))

vi.mock("../src/Runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/Runtime.ts")>()),
  evaluate: (_runtime: unknown, _script: string, args: ReadonlyArray<string>) => args
}))

const plan = (definition: unknown, attrs: Record<string, unknown>): Run => {
  const { implementation } = definition as { readonly implementation: (attrs: unknown) => unknown }
  implementation(attrs)
  const run = planned.runs[0]
  if (run === undefined) throw new Error("the body planned no tool run")
  return run
}

beforeEach(() => {
  planned.runs.length = 0
})

describe("Clean", () => {
  const clean = (paths: ReadonlyArray<string>, cwd = ".") =>
    plan(Clean, { runtime: {}, paths, deps: [], includeNodeModules: false, cwd })

  it.each(["./", ".//", "dist/../"])("refuses %s, which names the directory itself", (path) => {
    expect(() => clean([path])).toThrow("Clean only removes paths inside its directory")
  })

  it("accepts a child with a trailing slash", () => {
    expect(clean(["dist/"]).argv).toEqual(["dist/"])
  })

  it("still accepts ./ as the working directory", () => {
    expect(clean(["dist"], "./").cwd).toBe("./")
  })
})

describe("BiomeCheck", () => {
  const check = (pattern: string, format: boolean) =>
    plan(BiomeCheck, {
      packageManager: {},
      sources: [{ _tag: "Glob", pattern }],
      deps: [],
      config: { _tag: "File", path: "biome.json" },
      lint: true,
      format,
      unsafe: false,
      cwd: "."
    }).argv

  it("disables the formatter when format is false", () => {
    expect(check("src/**/*.ts", false)).toEqual([
      "biome",
      "check",
      "--formatter-enabled=false",
      "--config-path=biome.json",
      "src"
    ])
  })

  it("leaves the formatter alone when format is true", () => {
    expect(check("src/**/*.ts", true)).not.toContain("--formatter-enabled=false")
  })

  it.each([
    ["packages/@acme/app/src/**/*.ts", "packages/@acme/app/src"],
    ["packages/c++/src/*.ts", "packages/c++/src"],
    ["packages/@(a|b)/src/*.ts", "packages"],
    ["packages/+(a|b)/src/*.ts", "packages"]
  ])("reduces %s to %s", (pattern, path) => {
    expect(check(pattern, false).at(-1)).toBe(path)
  })
})
