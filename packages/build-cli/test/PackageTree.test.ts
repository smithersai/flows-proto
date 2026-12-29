/**
 * Unit coverage for the untrusted-cache boundary in the artifact store: a
 * poisoned manifest must never place bytes outside the outDir tree it is
 * materialized into, and a rebuild must heal a tampered CAS blob.
 */
import { createHash } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as PackageTree from "../src/PackageTree.ts"

vi.mock("node:os", { spy: true })

let root: string
let outside: string

beforeEach(async () => {
  const base = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-tree-")))
  root = NodePath.join(base, "workspace")
  outside = NodePath.join(base, "outside")
  await Fs.mkdir(root, { recursive: true })
  await Fs.mkdir(outside, { recursive: true })
})

afterEach(async () => {
  await Fs.rm(NodePath.dirname(root), { recursive: true, force: true }).catch(() => {})
})

describe("host tool lookup", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.mocked(Os.platform).mockReset()
  })

  it("resolves native Windows executables in PATH order and ignores repeated entries", async () => {
    vi.mocked(Os.platform).mockReturnValue("win32")
    vi.stubEnv("PATH", [outside, root, outside].join(NodePath.delimiter))
    const first = NodePath.join(outside, "tool.exe")
    const second = NodePath.join(root, "tool.exe")
    await Fs.writeFile(first, "", { mode: 0o755 })
    await Fs.writeFile(second, "", { mode: 0o755 })
    expect(PackageTree.findOnPath("tool")).toBe(first)
    expect(PackageTree.findAllOnPath("tool")).toEqual([first, second])
    expect(PackageTree.findAllOnPath("tool.exe")).toEqual([first, second])
  })

  it("resolves a package executable only in its own directory, preferring a native Windows binary", async () => {
    vi.mocked(Os.platform).mockReturnValue("win32")
    vi.stubEnv("PATH", outside)
    await Fs.writeFile(NodePath.join(outside, "tool.exe"), "", { mode: 0o755 })
    await Fs.writeFile(NodePath.join(root, "tool.cmd"), "", { mode: 0o755 })
    expect(PackageTree.findInDirectory(root, "tool")).toBeUndefined()

    const native = NodePath.join(root, "tool.exe")
    await Fs.writeFile(native, "", { mode: 0o755 })
    await Fs.writeFile(NodePath.join(root, "tool"), "", { mode: 0o755 })
    expect(PackageTree.findInDirectory(root, "tool")).toBe(native)
    expect(PackageTree.findInDirectory(root, "tool.exe")).toBe(native)
  })

  it("does not infer a command script or append a second extension on Windows", async () => {
    vi.mocked(Os.platform).mockReturnValue("win32")
    vi.stubEnv("PATH", root)
    await Fs.writeFile(NodePath.join(root, "tool.cmd"), "", { mode: 0o755 })
    await Fs.writeFile(NodePath.join(root, "tool.exe.exe"), "", { mode: 0o755 })
    await Fs.mkdir(NodePath.join(root, "tool.exe"))
    expect(PackageTree.findOnPath("tool")).toBeUndefined()
    expect(PackageTree.findOnPath("tool.exe")).toBeUndefined()
  })

  it("requires the literal executable name on POSIX", async () => {
    vi.mocked(Os.platform).mockReturnValue("linux")
    vi.stubEnv("PATH", root)
    const exe = NodePath.join(root, "tool.exe")
    await Fs.writeFile(exe, "", { mode: 0o755 })
    expect(PackageTree.findOnPath("tool")).toBeUndefined()
    expect(PackageTree.findOnPath("tool.exe")).toBe(exe)
    expect(PackageTree.findInDirectory(root, "tool")).toBeUndefined()
  })
})

const sha256 = (bytes: string): string => createHash("sha256").update(bytes).digest("hex")

describe("decodeManifest confines every untrusted path", () => {
  it("rejects an outDir that escapes the workspace with ..", () => {
    const decoded = PackageTree.decodeManifest({
      outDir: "../victim",
      entries: [{ path: "pwned.txt", kind: "file", digest: sha256("x"), executable: false, target: "" }]
    })
    expect(decoded).toBeUndefined()
  })

  it("rejects an absolute outDir", () => {
    const decoded = PackageTree.decodeManifest({
      outDir: "/etc",
      entries: []
    })
    expect(decoded).toBeUndefined()
  })

  it("rejects a link entry whose target is absolute", () => {
    const decoded = PackageTree.decodeManifest({
      outDir: "dist",
      entries: [{ path: "a", kind: "link", digest: "", executable: false, target: "/abs/escape" }]
    })
    expect(decoded).toBeUndefined()
  })

  it("rejects a link entry whose target contains ..", () => {
    const decoded = PackageTree.decodeManifest({
      outDir: "dist",
      entries: [{ path: "a", kind: "link", digest: "", executable: false, target: "../../escape" }]
    })
    expect(decoded).toBeUndefined()
  })

  it("accepts a well-formed manifest", () => {
    const decoded = PackageTree.decodeManifest({
      outDir: "dist",
      entries: [{ path: "a.txt", kind: "file", digest: sha256("art"), executable: false, target: "" }]
    })
    expect(decoded).toEqual({
      outDir: "dist",
      entries: [{ path: "a.txt", kind: "file", digest: sha256("art"), executable: false, target: "" }]
    })
  })
})

describe("materializeManifest never writes through a symlink out of the tree", () => {
  it("refuses a file entry written through a symlink entry that resolves outside", async () => {
    // A poisoned manifest whose link entry resolves outside the temp tree (via
    // a `..` hop through a pre-existing escaping symlink) followed by a file
    // beneath it. The realpath confinement in materializeManifest must refuse
    // to write the file through the symlink, leaving the outside tree untouched.
    const cas = NodePath.join(root, ".flows", "cas")
    await Fs.mkdir(cas, { recursive: true })
    const digest = sha256("payload")
    await Fs.writeFile(NodePath.join(cas, digest), "payload")
    // `seed` sits beside the outDir root and points at the external directory.
    // The temp tree is built as `dist`'s sibling, so a link target of `../seed`
    // resolves through it to `outside`.
    await Fs.symlink(outside, NodePath.join(root, "seed"))
    const manifest = {
      outDir: "dist",
      entries: [
        { path: "sub", kind: "link" as const, digest: "", executable: false, target: "../seed" },
        { path: "sub/b.txt", kind: "file" as const, digest, executable: false, target: "" }
      ]
    }
    let threw = false
    await PackageTree.materializeManifest(root, ".flows", manifest).catch(() => {
      threw = true
    })
    expect(threw).toBe(true)
    const escaped = await Fs.readFile(NodePath.join(outside, "b.txt"), "utf8").then(() => true, () => false)
    expect(escaped).toBe(false)
  })

  it("materializes a normal tree atomically", async () => {
    const cas = NodePath.join(root, ".flows", "cas")
    await Fs.mkdir(cas, { recursive: true })
    const digest = sha256("art")
    await Fs.writeFile(NodePath.join(cas, digest), "art")
    await PackageTree.materializeManifest(root, ".flows", {
      outDir: "dist",
      entries: [{ path: "a.txt", kind: "file", digest, executable: false, target: "" }]
    })
    expect(await Fs.readFile(NodePath.join(root, "dist", "a.txt"), "utf8")).toBe("art")
  })
})

describe("captureOutDir heals a tampered CAS blob", () => {
  it("rewrites an existing blob whose bytes no longer match its name", async () => {
    await Fs.mkdir(NodePath.join(root, "dist"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, "dist", "a.txt"), "art")
    const first = await PackageTree.captureOutDir(root, ".flows", "dist")
    const blob = NodePath.join(root, ".flows", "cas", first.entries[0]!.digest)
    // Tamper the stored blob, then re-capture the same content: the blob must be
    // rewritten to the correct bytes rather than trusted by name.
    await Fs.writeFile(blob, "tampered")
    await PackageTree.captureOutDir(root, ".flows", "dist")
    expect(await Fs.readFile(blob, "utf8")).toBe("art")
    expect(await PackageTree.verifyManifestBlobs(root, ".flows", first)).toBeUndefined()
  })
})

describe("scratchCopy keeps installed dependencies as host state", () => {
  it("links a real node_modules directory instead of copying its contents", async () => {
    await Fs.mkdir(NodePath.join(root, "node_modules", "fixture"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, "node_modules", "fixture", "index.js"), "export {}")
    await Fs.writeFile(NodePath.join(root, "source.ts"), "export const source = true")
    const scratch = await PackageTree.scratchCopy(root, ".flows")
    try {
      expect((await Fs.lstat(NodePath.join(scratch, "node_modules"))).isSymbolicLink()).toBe(true)
      expect(await Fs.realpath(NodePath.join(scratch, "node_modules"))).toBe(
        await Fs.realpath(NodePath.join(root, "node_modules"))
      )
      expect(await Fs.readFile(NodePath.join(scratch, "source.ts"), "utf8")).toContain("source = true")
    } finally {
      await Fs.rm(scratch, { recursive: true, force: true })
    }
  })

  it("links every nested node_modules, including a vendored repository's own install", async () => {
    await Fs.mkdir(NodePath.join(root, "packages", "app", "node_modules", "dep"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, "packages", "app", "node_modules", "dep", "index.js"), "export {}")
    await Fs.mkdir(NodePath.join(root, "vendor", "lib", "node_modules", ".pnpm", "big"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, "vendor", "lib", "node_modules", ".pnpm", "big", "blob"), "x".repeat(4096))
    await Fs.writeFile(NodePath.join(root, "vendor", "lib", "index.js"), "export const lib = true")
    const scratch = await PackageTree.scratchCopy(root, ".flows")
    try {
      for (const relative of ["packages/app/node_modules", "vendor/lib/node_modules"]) {
        const link = NodePath.join(scratch, ...relative.split("/"))
        expect((await Fs.lstat(link)).isSymbolicLink()).toBe(true)
        expect(await Fs.realpath(link)).toBe(await Fs.realpath(NodePath.join(root, ...relative.split("/"))))
      }
      expect(await Fs.readFile(NodePath.join(scratch, "vendor", "lib", "index.js"), "utf8")).toContain("lib = true")
      expect(await Fs.readFile(NodePath.join(scratch, "vendor", "lib", "node_modules", ".pnpm", "big", "blob"), "utf8"))
        .toHaveLength(4096)
    } finally {
      await Fs.rm(scratch, { recursive: true, force: true })
    }
  })

  it("omits the roots the caller is going to clear anyway", async () => {
    await Fs.mkdir(NodePath.join(root, "out", "nested"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, "out", "nested", "stale.js"), "stale")
    await Fs.writeFile(NodePath.join(root, "kept.txt"), "kept")
    const scratch = await PackageTree.scratchCopy(root, ".flows", ["out"])
    try {
      expect(await Fs.lstat(NodePath.join(scratch, "out")).then(() => true, () => false)).toBe(false)
      expect(await Fs.readFile(NodePath.join(scratch, "kept.txt"), "utf8")).toBe("kept")
    } finally {
      await Fs.rm(scratch, { recursive: true, force: true })
    }
  })
})
