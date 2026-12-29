import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ensureGitignored, resolveConfig, resolveRemoteCache } from "../src/Workspace.ts"

// Keep the directory, metadata and saved contents real. Only the open fails.
// This works even when changing permission bits cannot prevent a read.
vi.mock("node:fs/promises", async (source) => {
  const actual = await source<typeof Fs>()
  return { ...actual, open: vi.fn(actual.open) }
})

let root: string

beforeEach(async () => {
  root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-read-")))
})

afterEach(async () => {
  vi.mocked(Fs.open).mockReset()
  await Fs.rm(root, { recursive: true, force: true })
})

it("preserves the original ignore file when opening it is denied", async () => {
  const path = NodePath.join(root, ".gitignore")
  await Fs.writeFile(path, "/existing/\n")
  const denied = Object.assign(new Error("cannot open .gitignore"), { code: "EACCES" })
  vi.mocked(Fs.open).mockRejectedValueOnce(denied)

  await expect(ensureGitignored(root, ".flows")).rejects.toBe(denied)
  expect(Fs.open).toHaveBeenCalledWith(path, expect.any(Number))
  expect(await Fs.readFile(path, "utf8")).toBe("/existing/\n")
  expect(await Fs.readdir(root)).toEqual([".gitignore"])
})

it("propagates a denied declaration read through both configuration lookups", async () => {
  const path = NodePath.join(root, "BUILD.ts")
  await Fs.writeFile(path, "export {}\n")
  for (const lookup of [resolveConfig, resolveRemoteCache]) {
    const denied = Object.assign(new Error("cannot open BUILD.ts"), { code: "EACCES" })
    vi.mocked(Fs.open).mockRejectedValueOnce(denied)
    await expect(lookup(root)).rejects.toBe(denied)
    expect(Fs.open).toHaveBeenLastCalledWith(path, expect.any(Number))
  }
})
