import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import * as PackageDiscovery from "../src/PackageDiscovery.ts"

const temporaryDirectories: Array<string> = []

afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

/** Creates a private tree holding one placeholder module per relative path. */
const tree = async (...files: ReadonlyArray<string>): Promise<string> => {
  const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-cases-")))
  temporaryDirectories.push(root)
  await add(root, ...files)
  return root
}

const add = async (root: string, ...files: ReadonlyArray<string>): Promise<void> => {
  for (const file of files) {
    const path = NodePath.join(root, ...file.split("/"))
    await Fs.mkdir(NodePath.dirname(path), { recursive: true })
    await Fs.writeFile(path, "export {}\n", "utf8")
  }
}

const expectFailure = async (discovery: Promise<unknown>, code: string, message: string): Promise<void> => {
  await expect(discovery).rejects.toMatchObject({ code, message: expect.stringContaining(message) })
}

describe("workspace declaration lookup", () => {
  it("finds the nearest ancestor for either declaration location", async () => {
    const root = await tree("WORKSPACE.ts", "inner/.smithers/WORKSPACE.ts", "inner/src/deep/a.ts", "other/b.ts")
    const inner = NodePath.join(root, "inner")
    expect(await PackageDiscovery.findWorkspaceRoot(NodePath.join(inner, "src", "deep"))).toBe(inner)
    expect(await PackageDiscovery.findWorkspaceRoot(NodePath.join(root, "other"))).toBe(root)
  })

  it("stops at the filesystem root when no ancestor declares a workspace", async () => {
    const filesystemRoot = NodePath.parse(Os.tmpdir()).root
    expect(await PackageDiscovery.findWorkspaceRoot(filesystemRoot)).toBeUndefined()
  })

  it("prefers .smithers/WORKSPACE.ts and ignores a directory of that name", async () => {
    const root = await tree("WORKSPACE.ts", "both/WORKSPACE.ts", "both/.smithers/WORKSPACE.ts", "dir/WORKSPACE.ts/a.ts")
    expect(await PackageDiscovery.workspaceFileOf(root)).toBe("WORKSPACE.ts")
    expect(await PackageDiscovery.workspaceFileOf(NodePath.join(root, "both"))).toBe(".smithers/WORKSPACE.ts")
    expect(await PackageDiscovery.workspaceFileOf(NodePath.join(root, "dir"))).toBeUndefined()
  })

  it("locates a symlinked declaration but refuses to admit it", async () => {
    const root = await tree("real.ts")
    await Fs.symlink("real.ts", NodePath.join(root, "WORKSPACE.ts"))
    expect(await PackageDiscovery.findWorkspaceRoot(root)).toBe(root)
    expect(await PackageDiscovery.workspaceFileOf(root)).toBeUndefined()
    await expectFailure(PackageDiscovery.discover(root), "module_not_regular", "could not be admitted")
  })

  it("rejects a root without any workspace declaration", async () => {
    const root = await tree("PACKAGE.ts")
    await expectFailure(
      PackageDiscovery.discover(root),
      "workspace_root_invalid",
      "no .smithers/WORKSPACE.ts and no WORKSPACE.ts"
    )
  })
})

describe("package inventory", () => {
  it("walks its own .smithers directory and sorts paths by code unit", async () => {
    const root = await tree(
      ".smithers/WORKSPACE.ts",
      ".smithers/PACKAGE.ts",
      "a/PACKAGE.ts",
      "a-b/PACKAGE.ts",
      "Z/PACKAGE.ts",
      "Z/package.json"
    )
    expect(await PackageDiscovery.discover(root)).toEqual({
      root,
      workspaceFile: ".smithers/WORKSPACE.ts",
      packageFiles: [".smithers/PACKAGE.ts", "Z/PACKAGE.ts", "a-b/PACKAGE.ts", "a/PACKAGE.ts"],
      cacheDirectory: ".flows",
      repositories: []
    })
  })

  it("prunes tool directories, the configured cache and the fixed store", async () => {
    const root = await tree(
      "WORKSPACE.ts",
      ".git/PACKAGE.ts",
      "lib/node_modules/dep/PACKAGE.ts",
      "build/cache/PACKAGE.ts",
      "build/PACKAGE.ts",
      ".flows/PACKAGE.ts",
      ".flows/store/PACKAGE.ts"
    )
    const custom = await PackageDiscovery.discover(root, { cacheDirectory: "build/cache" })
    expect(custom.cacheDirectory).toBe("build/cache")
    expect(custom.packageFiles).toEqual([".flows/PACKAGE.ts", "build/PACKAGE.ts"])
    const standard = await PackageDiscovery.discover(root)
    expect(standard.packageFiles).toEqual(["build/PACKAGE.ts", "build/cache/PACKAGE.ts"])
  })

  it("treats directories with declaration names as ordinary directories", async () => {
    const root = await tree("WORKSPACE.ts", "docs/PACKAGE.ts/inner/PACKAGE.ts", "docs/WORKSPACE.ts/PACKAGE.ts")
    const { packageFiles } = await PackageDiscovery.discover(root)
    expect(packageFiles).toEqual(["docs/PACKAGE.ts/inner/PACKAGE.ts", "docs/WORKSPACE.ts/PACKAGE.ts"])
  })

  it("does not follow symlinked directories but rejects a symlinked PACKAGE.ts", async () => {
    const root = await tree("WORKSPACE.ts", "lib/PACKAGE.ts", "app/index.ts")
    await Fs.symlink(NodePath.join(root, "lib"), NodePath.join(root, "alias"), "dir")
    expect((await PackageDiscovery.discover(root)).packageFiles).toEqual(["lib/PACKAGE.ts"])
    await Fs.symlink(NodePath.join(root, "lib", "PACKAGE.ts"), NodePath.join(root, "app", "PACKAGE.ts"))
    await expectFailure(PackageDiscovery.discover(root), "module_not_regular", "PACKAGE.ts is a symbolic link")
  })

  it("ignores .gitmodules paths that do not name a directory below the root", async () => {
    const root = await tree("WORKSPACE.ts", "lib/PACKAGE.ts")
    const paths = ["../lib", "/lib", ".", "./"].map((path) => `\tpath = ${path}\n`)
    await Fs.writeFile(NodePath.join(root, ".gitmodules"), `[submodule "odd"]\n${paths.join("")}`, "utf8")
    expect((await PackageDiscovery.discover(root)).packageFiles).toEqual(["lib/PACKAGE.ts"])
  })

  it("rejects paths that differ only by case", async (context) => {
    const root = await tree("WORKSPACE.ts", "Lib/PACKAGE.ts", "lib/PACKAGE.ts")
    const spellings = (await Fs.readdir(root)).filter((name) => name.toLowerCase() === "lib")
    // A case-insensitive filesystem cannot represent the collision.
    if (spellings.length < 2) context.skip()
    await expectFailure(PackageDiscovery.discover(root), "case_collision", "Lib/PACKAGE.ts and lib/PACKAGE.ts")
  })

  it("accepts the maximum depth and fails one directory beyond it", async () => {
    const deepest = Array.from({ length: 256 }, () => "d").join("/")
    const root = await tree("WORKSPACE.ts", `${deepest}/PACKAGE.ts`)
    expect((await PackageDiscovery.discover(root)).packageFiles).toEqual([`${deepest}/PACKAGE.ts`])
    await Fs.mkdir(NodePath.join(root, deepest, "d"))
    await expectFailure(PackageDiscovery.discover(root), "inventory_limit_exceeded", "depth limit of 256")
  }, 30_000)

  it("rejects with the caller's abort reason", async () => {
    const root = await tree("WORKSPACE.ts", "PACKAGE.ts")
    const reason = new Error("discovery cancelled")
    await expect(PackageDiscovery.discover(root, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  })
})

describe("repository boundaries", () => {
  it("keeps declared repositories opaque and sorts them by name", async () => {
    const root = await tree(
      "WORKSPACE.ts",
      "PACKAGE.ts",
      "vendor/one/WORKSPACE.ts",
      "vendor/one/PACKAGE.ts",
      "vendor/two/.smithers/WORKSPACE.ts",
      "vendor/two/PACKAGE.ts"
    )
    const discovery = await PackageDiscovery.discover(root, {
      repositories: { zeta: { path: "vendor/one" }, alpha: { path: "vendor/two" } }
    })
    expect(discovery.packageFiles).toEqual(["PACKAGE.ts"])
    expect(discovery.repositories).toEqual([
      { name: "alpha", path: "vendor/two" },
      { name: "zeta", path: "vendor/one" }
    ])
  })

  it.each([
    ["absent", "path is not a directory: vendor/absent"],
    ["file.ts", "path is not a directory: vendor/file.ts"],
    ["plain", "at vendor/plain has no .smithers/WORKSPACE.ts and no WORKSPACE.ts"]
  ])("rejects the invalid repository vendor/%s", async (name, message) => {
    const root = await tree("WORKSPACE.ts", "vendor/file.ts", "vendor/plain/PACKAGE.ts")
    const discovery = PackageDiscovery.discover(root, { repositories: { dep: { path: `vendor/${name}` } } })
    await expectFailure(discovery, "local_repository_invalid", `workspace repo "dep" ${message}`)
  })

  it("suggests a sanitized declaration for an undeclared .smithers workspace", async () => {
    const root = await tree("WORKSPACE.ts", "packages/my app+v2/.smithers/WORKSPACE.ts")
    const discovery = PackageDiscovery.discover(root)
    await expectFailure(
      discovery,
      "nested_workspace_undeclared",
      "nested workspace packages/my app+v2/.smithers/WORKSPACE.ts is not declared"
    )
    await expect(discovery).rejects.toThrow("my-app-v2: S.LocalRepository(\"packages/my app+v2\")")
  })

  it("reports a nested workspace whose declaration is a symlink", async () => {
    const root = await tree("WORKSPACE.ts", "nested/real.ts")
    await Fs.symlink("real.ts", NodePath.join(root, "nested", "WORKSPACE.ts"))
    await expectFailure(
      PackageDiscovery.discover(root),
      "nested_workspace_undeclared",
      "nested workspace nested/WORKSPACE.ts is not declared"
    )
  })
})
