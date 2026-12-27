import { describe, expect, it } from "vitest"
import { declaredToolchain, defaultToolchain, packageManagerEnvironment, runInstall } from "../src/engine.ts"

describe("install engine boundary", () => {
  it("withholds default and workspace-declared cache credentials from package managers", () => {
    const environment = packageManagerEnvironment(
      {
        PATH: "/bin",
        SMITHERS_CACHE_URL: "https://cache.example.test",
        SMITHERS_CACHE_TOKEN: "default-secret",
        WORKSPACE_CACHE_SECRET: "custom-secret"
      },
      ["WORKSPACE_CACHE_SECRET"],
      false
    )

    expect(environment).toEqual({ PATH: "/bin" })
    expect(Object.isFrozen(environment)).toBe(true)
  })

  it("matches environment names case-insensitively on Windows", () => {
    const environment = packageManagerEnvironment(
      {
        Path: "C:\\Windows",
        smithers_cache_token: "secret",
        Custom_Token: "custom"
      },
      ["CUSTOM_TOKEN"],
      true
    )

    expect(environment).toEqual({ Path: "C:\\Windows" })
  })

  it("omits Windows x86 program folder aliases without forwarding non-portable names", () => {
    const source = {
      Path: "bin",
      "ProgramFiles(x86)": "apps",
      "CommonProgramFiles(x86)": "shared",
      smithers_cache_token: "secret"
    }
    expect(packageManagerEnvironment(source, [], true)).toEqual({ Path: "bin" })
    expect(() => packageManagerEnvironment(source, [], false)).toThrow("non-portable name")
    expect(() => packageManagerEnvironment({ "CUSTOM(VAR)": "other" }, [], true)).toThrow("non-portable name")
  })

  it("rejects malformed sensitive-name declarations", () => {
    expect(() => packageManagerEnvironment({}, ["BAD-NAME"])).toThrow("invalid environment name")
    expect(() => packageManagerEnvironment({}, Array.from({ length: 65 }, () => "TOKEN")))
      .toThrow("at most 64")
  })

  it("rejects hostile environment shapes without invoking accessors", () => {
    let reads = 0
    const source = Object.defineProperty({ PATH: "/bin" }, "SECRET", {
      enumerable: true,
      get: () => {
        reads += 1
        return "secret"
      }
    })
    expect(() => packageManagerEnvironment(source)).toThrow(/must be an enumerable data property/)
    expect(reads).toBe(0)
    expect(() => packageManagerEnvironment({ PATH: "/bin", Path: "/other" }, [], true)).toThrow(
      /repeats a case-insensitive name/
    )
    expect(() => packageManagerEnvironment({ TOKEN: 42 } as never)).toThrow(/string or undefined/)
  })

  it("bounds the portable environment by entry count and encoded bytes", () => {
    const full = Object.fromEntries(Array.from({ length: 4096 }, (_, i) => ["KEY_" + i, ""]))
    expect(Object.keys(packageManagerEnvironment(full))).toHaveLength(4096)
    expect(() => packageManagerEnvironment({ ...full, EXTRA: "" })).toThrow("4096")
    const text = "é".repeat(131_071)
    expect(packageManagerEnvironment({ XX: text, ABSENT: undefined })).toEqual({ XX: text })
    expect(() => packageManagerEnvironment({ XXX: text })).toThrow("262144")
    for (const bad of ["A\0B", "\uD800"]) {
      expect(() => packageManagerEnvironment({ PATH: bad })).toThrow("usable text")
    }
  })

  it("rejects non-record environments and sparse lists of excluded variables", () => {
    for (const source of [null, [], 1]) {
      expect(() => packageManagerEnvironment(source as never)).toThrow("must be an object")
    }
    expect(() => packageManagerEnvironment({}, [], 1 as never)).toThrow("windows must be a boolean")
    expect(() => packageManagerEnvironment({}, "KEY" as never)).toThrow("inspectable array")
    expect(() => packageManagerEnvironment({}, new Array<string>(1))).toThrow("only data entries")
    expect(() => packageManagerEnvironment({}, [42] as never)).toThrow("invalid environment name")
  })

  it("selects manager and runtime executables from explicit package declarations", () => {
    const packageManager = {
      name: "pnpm",
      version: "11.21.0",
      executable: "pnpm.exe",
      runtime: { name: "node", version: "22.19.0", executable: "node.exe" }
    }
    expect(declaredToolchain({ packageManager })).toEqual({
      manager: "pnpm",
      managerVersion: "11.21.0",
      managerExecutable: "pnpm.exe",
      runtime: "node",
      runtimeVersion: "22.19.0",
      runtimeExecutable: "node.exe"
    })
    for (const runtime of [null, undefined, { name: "unsupported" }]) {
      const actual = declaredToolchain({ packageManager: { ...packageManager, runtime } })
      expect(actual.managerExecutable).toBe("pnpm.exe")
      expect(actual.runtime).toBe(defaultToolchain.runtime)
      expect(actual.runtimeVersion).toBe(defaultToolchain.runtimeVersion)
      expect(actual.runtimeExecutable).toBeUndefined()
    }
  })

  it("uses defaults for incomplete or inherited toolchain declarations without reading getters", () => {
    const getter = Object.defineProperty({}, "packageManager", {
      get: () => {
        throw new Error("unexpected read")
      }
    })
    const inherited = Object.create({ name: "bun", version: "1.3.14" })
    for (const attrs of [null, 42, getter, { packageManager: null }, { packageManager: inherited }]) {
      expect(declaredToolchain(attrs)).toBe(defaultToolchain)
    }
    for (const packageManager of [{ name: "bun" }, { name: 1 }, { name: "other", version: "1" }]) {
      expect(declaredToolchain({ packageManager })).toBe(defaultToolchain)
    }
  })

  it("snapshots the supplied environment", () => {
    const source = { PATH: "/first" }
    const environment = packageManagerEnvironment(source)
    source.PATH = "/second"
    expect(environment).toEqual({ PATH: "/first" })
  })

  it("refuses a cache directory that disagrees with the install Flow boundary", async () => {
    await expect(runInstall("/path/need/not/exist", { cacheDirectory: "custom-cache" }))
      .rejects.toThrow(/declared store boundary/)
  })

  it("validates install options before touching the workspace", async () => {
    let reads = 0
    const accessor = Object.defineProperty({}, "cacheDirectory", {
      enumerable: true,
      get: () => {
        reads += 1
        return ".flows"
      }
    })
    await expect(runInstall("/path/need/not/exist", accessor)).rejects.toThrow(/data property/)
    expect(reads).toBe(0)
    await expect(runInstall("/path/need/not/exist", { typo: true } as never)).rejects.toThrow(
      /unknown property/
    )
    await expect(runInstall("/path/need/not/exist", { signal: {} as AbortSignal })).rejects.toThrow(
      /must be an AbortSignal/
    )
  })
})
