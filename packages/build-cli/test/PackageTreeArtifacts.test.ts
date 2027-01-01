/**
 * Model the output tree independently of the store. A path owns its mode,
 * a blob owns only bytes, and a link owns its literal target even if absent.
 */
import { createHash } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import { join } from "node:path"
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest"
import * as PackageTree from "../src/PackageTree.ts"

let root: string
const cache = ".build/cache"
const outDir = "pkg/dist"

beforeEach(async () => {
  root = await Fs.mkdtemp(join(Os.tmpdir(), "smthrs-artifacts-"))
})

afterEach(async () => {
  await Fs.rm(root, { recursive: true, force: true })
})

const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

// Windows chmod controls writability. It cannot persist the POSIX execute bits.
const windows = Os.platform() === "win32"
const restoredMode = (executable: boolean): number => windows ? 0o666 : executable ? 0o755 : 0o644

const states = {
  absent: undefined,
  empty: { bytes: Buffer.alloc(0), executable: false },
  emptyExec: { bytes: Buffer.alloc(0), executable: true },
  binary: { bytes: Buffer.from([0, 255, 10]), executable: false },
  binaryExec: { bytes: Buffer.from([0, 255, 10]), executable: true }
}
type State = keyof typeof states
const choices = Object.keys(states) as Array<State>
const trees = choices.flatMap((tool) =>
  choices.flatMap((data) => ["", join("bin", "tool"), "data"].map((link) => ({ tool, data, link })))
)

const expectedTree = (tool: State, data: State, link: string): PackageTree.OutDirManifest => {
  const entries: Array<PackageTree.ManifestEntry> = []
  const addFile = (path: string, state: State) => {
    const file = states[state]
    if (file !== undefined) {
      entries.push({
        path,
        kind: "file",
        digest: digest(file.bytes),
        executable: !windows && file.executable,
        target: ""
      })
    }
  }
  addFile("bin/tool", tool)
  if (link !== "") entries.push({ path: "current", kind: "link", digest: "", executable: false, target: link })
  addFile("data", data)
  return { outDir, entries }
}

describe("output tree round trip", () => {
  // 5 states at each file path × 3 choices for the optional symlink.
  it.each(trees)("restores tool=$tool data=$data link='$link' over stale output", async ({ tool, data, link }) => {
    const build = join(root, "build")
    const source = join(build, outDir)
    const destination = join(root, outDir)
    await Fs.mkdir(source, { recursive: true })

    const expected = expectedTree(tool, data, link)
    const blobs = new Set(expected.entries.filter((entry) => entry.kind === "file").map((entry) => entry.digest))
    const files = [["bin/tool", states[tool]], ["data", states[data]]] as const
    for (const [path, file] of files) {
      if (file === undefined) continue
      if (path === "bin/tool") await Fs.mkdir(join(source, "bin"))
      await Fs.writeFile(join(source, path), file.bytes)
      // A group-only execute bit must also count as executable.
      await Fs.chmod(join(source, path), file.executable ? 0o610 : 0o600)
    }
    if (link !== "") await Fs.symlink(link, join(source, "current"))

    const captured = await PackageTree.captureOutDir(build, cache, outDir, root)
    await Fs.rm(build, { recursive: true })
    expect(captured).toEqual(expected)
    expect((await Fs.readdir(join(root, cache, "cas"))).sort()).toEqual([...blobs].sort())
    const restored = PackageTree.decodeManifest(JSON.parse(JSON.stringify(captured)))
    assert.isDefined(restored)
    expect(restored).toEqual(expected)
    expect(await PackageTree.verifyManifestBlobs(root, cache, restored)).toBeUndefined()

    await Fs.mkdir(destination, { recursive: true })
    await Fs.writeFile(join(destination, "stale"), "old")
    await PackageTree.materializeManifest(root, cache, restored)
    const paths = expected.entries.map((entry) => join(entry.path))
    if (states[tool] !== undefined) paths.push("bin")
    expect((await Fs.readdir(destination, { recursive: true })).sort()).toEqual(paths.sort())
    for (const [path, file] of files) {
      if (file === undefined) continue
      const output = join(destination, path)
      expect(await Fs.readFile(output)).toEqual(file.bytes)
      expect((await Fs.lstat(output)).mode & 0o777).toBe(restoredMode(file.executable))
    }
    if (link !== "") expect(await Fs.readlink(join(destination, "current"))).toBe(link)
    expect(await PackageTree.treeMatchesManifest(root, restored)).toBeUndefined()
  })
})

describe("artifact restoration boundaries", () => {
  it("reports the first changed entry even when a redirected link still reads the same bytes", async () => {
    const directory = join(root, outDir)
    const link = join(directory, "current")
    const data = join(directory, "data")
    await Fs.mkdir(directory, { recursive: true })
    await Fs.writeFile(data, "original")
    await Fs.writeFile(join(directory, "other"), "original")
    await Fs.symlink("data", link)
    const manifest = await PackageTree.captureOutDir(root, cache, outDir)

    await Fs.rm(link)
    await Fs.symlink("other", link)
    const changedLink = "pkg/dist/current does not match the captured symlink"
    expect(await PackageTree.treeMatchesManifest(root, manifest)).toBe(changedLink)
    await Fs.writeFile(data, "changed")
    expect(await PackageTree.treeMatchesManifest(root, manifest)).toBe(changedLink)
    await Fs.rm(link)
    await Fs.symlink("data", link)
    expect(await PackageTree.treeMatchesManifest(root, manifest)).toBe(
      "pkg/dist/data does not match the captured content"
    )
    await PackageTree.materializeManifest(root, cache, manifest)
    expect(await Fs.readFile(link, "utf8")).toBe("original")
    expect(await PackageTree.treeMatchesManifest(root, manifest)).toBeUndefined()
  })

  it("restores a nested standalone file independently of subsequent edits to the output", async () => {
    const path = "release/assets/index"
    const output = join(root, path)
    await Fs.mkdir(join(root, "release/assets"), { recursive: true })
    await Fs.writeFile(output, "first")
    const file = await PackageTree.captureFile(root, cache, path)
    await Fs.rm(join(root, "release"), { recursive: true })
    await PackageTree.materializeFile(root, cache, file)
    expect(await Fs.readFile(output, "utf8")).toBe("first")
    expect((await Fs.stat(output)).mode & 0o777).toBe(restoredMode(false))

    await Fs.writeFile(output, "second")
    expect(await PackageTree.verifyFileManifest(root, cache, file)).toBeUndefined()
    await PackageTree.materializeFile(root, cache, file)
    expect(await Fs.readFile(output, "utf8")).toBe("first")
    await Fs.rm(join(root, cache, "cas", file.digest))
    expect(await PackageTree.verifyFileManifest(root, cache, file)).toBe("cas blob missing for release/assets/index")
    await expect(PackageTree.materializeFile(root, cache, file)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await Fs.readFile(output, "utf8")).toBe("first")
    expect(await Fs.readdir(join(root, "release/assets"))).toEqual(["index"])
  })

  it("keeps the old tree and cleans up partial output if the second blob is missing", async () => {
    const directory = join(root, outDir)
    await Fs.mkdir(directory, { recursive: true })
    await Fs.writeFile(join(directory, "a"), "new")
    await Fs.writeFile(join(directory, "b"), "second")
    const manifest = await PackageTree.captureOutDir(root, cache, outDir)
    await Fs.writeFile(join(directory, "a"), "old")
    await Fs.rm(join(directory, "b"))
    await Fs.rm(join(root, cache, "cas", digest(Buffer.from("second"))))

    expect(await PackageTree.verifyManifestBlobs(root, cache, manifest)).toBe("cas blob missing for pkg/dist/b")
    await expect(PackageTree.materializeManifest(root, cache, manifest)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await Fs.readdir(join(root, "pkg"))).toEqual(["dist"])
    expect(await Fs.readdir(directory)).toEqual(["a"])
    expect(await Fs.readFile(join(directory, "a"), "utf8")).toBe("old")
  })

  // Immediately before, at and after the 64 KiB streaming read boundary.
  it.each([65535, 65536, 65537])("shares a %i-byte blob across outputs with different requested modes", async (n) => {
    const bytes = Buffer.alloc(n, 0x41)
    bytes[n - 1] = 0xff
    const build = join(root, "build")
    await Fs.mkdir(join(build, outDir), { recursive: true })
    await Fs.writeFile(join(build, outDir, "data"), bytes)
    await Fs.writeFile(join(build, "tool"), bytes)
    await Fs.chmod(join(build, "tool"), 0o755)
    const file = await PackageTree.captureFile(build, cache, "tool", root)
    expect(file).toEqual({ path: "tool", digest: digest(bytes), executable: !windows })
    expect(await PackageTree.verifyFileManifest(root, cache, file)).toBeUndefined()
    const tree = await PackageTree.captureOutDir(build, cache, outDir, root)
    await Fs.rm(build, { recursive: true })

    const decoded = PackageTree.decodeFileManifest(JSON.parse(JSON.stringify(file)))
    assert.isDefined(decoded)
    expect(decoded).toEqual(file)
    expect(await Fs.readdir(join(root, cache, "cas"))).toEqual([file.digest])
    await Fs.writeFile(join(root, "tool"), "stale")
    await PackageTree.materializeFile(root, cache, decoded)
    await PackageTree.materializeManifest(root, cache, tree)
    expect((await Fs.readFile(join(root, "tool"))).equals(bytes)).toBe(true)
    expect((await Fs.readFile(join(root, outDir, "data"))).equals(bytes)).toBe(true)
    expect((await Fs.stat(join(root, "tool"))).mode & 0o777).toBe(restoredMode(true))
    expect((await Fs.stat(join(root, outDir, "data"))).mode & 0o777).toBe(restoredMode(false))
  })
})
