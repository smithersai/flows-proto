import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { type CachedResult, openCache } from "../src/Cache.ts"

vi.mock("node:fs/promises", async (source) => {
  const actual = await source<typeof Fs>()
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open) }
})

const result: CachedResult = {
  key: "alpha",
  target: "Test",
  label: "//:test",
  exitOk: true,
  output: { ok: true },
  storedAt: "2026-08-14T00:00:00.000Z"
}

let root: string

beforeEach(async () => {
  root = await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-cache-publication-"))
})

afterEach(async () => {
  vi.mocked(Fs.lstat).mockReset()
  vi.mocked(Fs.open).mockReset()
  await Fs.rm(root, { recursive: true, force: true })
})

// Publish a real replacement between lstat and open, independent of scheduling.
const readDuringPublication = async (
  replacements: number,
  contents = Buffer.from(JSON.stringify(result))
): Promise<CachedResult | null> => {
  const actual = await vi.importActual<typeof Fs>("node:fs/promises")
  const cache = await openCache({ workspaceRoot: root })
  try {
    await cache.put(result.key, result)
    const path = NodePath.join(root, ".flows/cache/al/alpha.json")
    const temporary = path + ".next"
    const open = vi.mocked(Fs.open).mockClear()
    for (let index = 0; index < replacements; index++) {
      open.mockImplementationOnce(async (...args) => {
        await Fs.writeFile(temporary, contents)
        await Fs.rename(temporary, path)
        return actual.open(...args)
      })
    }
    return await cache.get(result.key)
  } finally {
    await cache.close()
  }
}

it("reads a stable entry after all eight writers have published", async () => {
  expect(await readDuringPublication(7)).toEqual(result)
  expect(Fs.open).toHaveBeenCalledTimes(8)
})

it("returns a bounded miss when every open sees a different file", async () => {
  expect(await readDuringPublication(8)).toBeNull()
  expect(Fs.open).toHaveBeenCalledTimes(8)
})

it("bounds full reads separately when the new entry contains invalid UTF-8", async () => {
  expect(await readDuringPublication(1, Buffer.from([0xff]))).toBeNull()
  expect(Fs.open).toHaveBeenCalledTimes(4)
})

it("rechecks a detached inode before opening the newly published file", async () => {
  const cache = await openCache({ workspaceRoot: root })
  try {
    await cache.put(result.key, result)
    const detached = await Fs.lstat(NodePath.join(root, ".flows/cache/al/alpha.json"), { bigint: true })
    detached.nlink = 0n
    vi.mocked(Fs.open).mockClear()
    vi.mocked(Fs.lstat).mockClear().mockResolvedValueOnce(detached)
    expect(await cache.get(result.key)).toEqual(result)
    expect(Fs.lstat).toHaveBeenCalledTimes(2)
    expect(Fs.open).toHaveBeenCalledTimes(1)
  } finally {
    await cache.close()
  }
})
