import * as Input from "@smthrs/targets/Input"
import type * as Target from "@smthrs/targets/Target"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  discoverable,
  ensureGitignored,
  isGitPath,
  resolveConfig,
  resolveRemoteCache,
  Workspace
} from "../src/Workspace.ts"

// Each fixture BUILD.ts evaluates its own copy of the targets package.
vi.setConfig({ testTimeout: 60_000 })

const configModule = import.meta.resolve("../../targets/src/Config.ts")
const smithersModule = import.meta.resolve("../../targets/src/Smithers.ts")

interface GitReply {
  readonly error: Error | null
  readonly stdout: string | Buffer
  readonly stderr: string | Buffer
}

const git = vi.hoisted(() => ({
  calls: [] as Array<ReadonlyArray<string>>,
  reply: (_args: ReadonlyArray<string>): GitReply => ({ error: null, stdout: "", stderr: "" })
}))

vi.mock("node:child_process", () => ({
  execFile: (
    _file: string,
    args: ReadonlyArray<string>,
    _options: unknown,
    callback: (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void
  ): void => {
    git.calls.push(args)
    const { error, stderr, stdout } = git.reply(args)
    callback(error, stdout, stderr)
  }
}))

const succeeded = (stdout: string | Buffer): GitReply => ({ error: null, stdout, stderr: "" })

const failed = (code: string | number, stderr: string | Buffer = ""): GitReply => ({
  error: Object.assign(new Error("git did not finish"), { code }),
  stdout: "",
  stderr
})

let root: string

const write = async (relative: string, text: string): Promise<void> => {
  const path = NodePath.join(root, relative)
  await Fs.mkdir(NodePath.dirname(path), { recursive: true })
  await Fs.writeFile(path, text, "utf8")
}

/** A BUILD.ts whose exports are distinct but structurally identical targets. */
const build = (...names: ReadonlyArray<string>): string =>
  `import { DepsLint, file, glob, PackageManager, Runtime } from "${smithersModule}"\n` +
  "const runtime = Runtime.Node({ version: \">=22.19.0\" })\n" +
  "const packageManager = PackageManager.Pnpm({ version: \"11.21.0\", runtime })\n" +
  "const make = () => DepsLint({\n" +
  "  runtime,\n" +
  "  packageManager,\n" +
  "  packageJson: file(\"package.json\"),\n" +
  "  sources: [glob(\"src/**/*.ts\")],\n" +
  "  deps: [],\n" +
  "  tool: \"knip\",\n" +
  "  ignoreDependencies: [],\n" +
  "  ignoreBinaries: [],\n" +
  "  cwd: \".\"\n" +
  "})\n" +
  names.map((name) => `export const ${name} = make()\n`).join("")

const only = async (workspace: Workspace, label: string): Promise<Target.AnyTarget> => {
  const targets = await workspace.targets(label)
  expect(targets).toHaveLength(1)
  return targets[0]!
}

const declared = (value: object): Input.Declared => value as Input.Declared

beforeEach(async () => {
  git.calls.length = 0
  git.reply = () => failed("ENOENT")
  root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-workspace-cases-")))
})

afterEach(async () => {
  await Fs.rm(root, { recursive: true, force: true })
})

describe("git listing edge cases", () => {
  it("accepts an empty listing without walking the filesystem", async () => {
    await write("untracked.ts", "export {}\n")
    git.reply = () => succeeded("")
    expect((await Workspace.make(root, root)).files).toEqual([])
  })

  it("decodes bytes and sorts by code unit", async () => {
    git.reply = () => succeeded(Buffer.from("b.ts\0é.ts\0B.ts\0a.ts\0"))
    expect((await Workspace.make(root, root)).files).toEqual(["B.ts", "a.ts", "b.ts", "é.ts"])
  })

  it.each([
    ["an empty record", "a.ts\0\0", /empty path record/],
    ["an oversized path", `${"a".repeat(16 * 1024 + 1)}\0`, /path longer than 16384 bytes/],
    ["too many paths", "a\0".repeat(500_001), /more than 500000 paths/],
    ["invalid UTF-8", Buffer.from([0xc3, 0x28, 0]), /returned stdout that is not valid UTF-8/]
  ])("refuses %s", async (_name, stdout, message) => {
    git.reply = () => succeeded(stdout)
    await expect(Workspace.make(root, root)).rejects.toThrow(message)
  })

  it("falls back when git is not executable", async () => {
    await write("src/index.ts", "export {}\n")
    git.reply = () => failed("EACCES")
    expect((await Workspace.make(root, root)).files).toEqual(["src/index.ts"])
  })

  it("does not fall back on a mismatched status, undecodable stderr, or a refused spawn", async () => {
    git.reply = () => failed(1, "fatal: not a git repository")
    await expect(Workspace.make(root, root)).rejects.toThrow(/failed: fatal: not a git repository/)
    git.reply = () => failed(128, Buffer.from([0xff]))
    await expect(Workspace.make(root, root)).rejects.toThrow(/returned stderr that is not valid UTF-8/)
    git.reply = () => {
      throw new Error("spawn refused")
    }
    await expect(Workspace.make(root, root)).rejects.toThrow("spawn refused")
  })

  it("validates paths passed directly to the public helpers", () => {
    for (const path of ["C:drive.ts", ".", "..", "src/"]) expect(isGitPath(path)).toBe(false)
    expect(() => discoverable(["é".repeat(8 * 1024 + 1)], ".flows")).toThrow(/longer than 16384 bytes/)
    expect(discoverable(["a/node_modules/x.js", "node_modules.ts"], ".flows")).toEqual(["node_modules.ts"])
  })
})

describe("workspace roots and configuration", () => {
  it("refuses a root that is a file", async () => {
    await write("plain.txt", "text\n")
    await expect(Workspace.make(NodePath.join(root, "plain.txt"))).rejects.toThrow(/workspace is not a directory/)
  })

  it("derives the current package only from a cwd inside the root", async () => {
    await write("packages/a/BUILD.ts", "export {}\n")
    expect((await Workspace.make(root, NodePath.join(root, "packages/a"))).currentPackage).toBe("packages/a")
    expect((await Workspace.make(root, NodePath.dirname(root))).currentPackage).toBe("")
  })

  it("selects the first configuration by code unit and merges the flag over it", async () => {
    await write(
      "BUILD.ts",
      `import { Workspace } from "${configModule}"\n` +
        "export const a = Workspace({ cacheDirectory: \"lower\" })\n" +
        "export const Z = Workspace({ gitignored: true })\n"
    )
    expect(await resolveConfig(root)).toEqual({ cacheDirectory: ".flows", gitignored: true })
    expect(await resolveConfig(root, "flag")).toEqual({ cacheDirectory: "flag", gitignored: true })
  })

  it("ignores a blank endpoint override and refuses an insecure one", async () => {
    await write("BUILD.ts", "export const unrelated = { endpoint: \"ignored\" }\n")
    expect(await resolveRemoteCache(root, " \t ")).toBeUndefined()
    await expect(resolveRemoteCache(root, "http://insecure.example.test")).rejects.toThrow(/use HTTPS/)
  })
})

describe("gitignore entry forms", () => {
  it.each([
    ["an empty file", "", "/build/cache/\n"],
    ["a comment", "# /build/cache/\n", "# /build/cache/\n/build/cache/\n"],
    ["a negation", "!/build/cache/\n", "!/build/cache/\n/build/cache/\n"],
    ["a longer sibling", "/build/cache-old/\n", "/build/cache-old/\n/build/cache/\n"],
    ["a CRLF entry", "/dist/\r\n/build/cache/\r\n", "/dist/\r\n/build/cache/\r\n"],
    ["an unterminated entry", "build/cache", "build/cache"]
  ])("handles %s", async (_name, before, after) => {
    await write(".gitignore", before)
    await ensureGitignored(root, "build/cache/")
    expect(await Fs.readFile(NodePath.join(root, ".gitignore"), "utf8")).toBe(after)
  })

  it.skipIf(process.platform === "win32")("reports a lookup failure other than absence", async () => {
    await write("plain.txt", "text\n")
    await expect(ensureGitignored(NodePath.join(root, "plain.txt"), ".flows"))
      .rejects.toMatchObject({ code: "ENOTDIR" })
  })
})

describe("BUILD.ts resolution", () => {
  it.each([
    ["lib", ["app", "lib", "nodeModules"]],
    ["nodeModules", ["app", "nodeModules"]],
    ["app", ["app", "other"]],
    ["single", ["single"]]
  ])("selects %s as the default target", async (expected, names) => {
    await write("packages/app/BUILD.ts", build(...names))
    const workspace = await Workspace.make(root, root)
    const target = await only(workspace, "//packages/app")
    expect(target).toBe((await workspace.packageTargets("packages/app")).get(expected))
  })

  it("reports ambiguous defaults, missing targets, and missing packages", async () => {
    await write("packages/app/BUILD.ts", build("first", "second"))
    const workspace = await Workspace.make(root, root)
    await expect(workspace.targets("//packages/app")).rejects.toThrow(/no unambiguous default target/)
    await expect(workspace.targets("//packages/app:absent"))
      .rejects.toThrow("target not found: //packages/app:absent")
    await expect(workspace.targets("//missing:lint")).rejects.toThrow(/has no BUILD\.ts and matches no default target/)
  })

  it("evaluates only the packages a pattern selects", async () => {
    await write("packages/a/BUILD.ts", build("lintA"))
    await write("packages/b/BUILD.ts", build("lintB"))
    await write("packages-extra/BUILD.ts", "throw new Error(\"fixture evaluated\")\nexport {}\n")
    const workspace = await Workspace.make(root, root)
    const targets = await workspace.targets("//packages/...")
    expect(await Promise.all(targets.map((target) => workspace.label(target))))
      .toEqual(["//packages/a:lintA", "//packages/b:lintB"])
    await expect(workspace.targets("//packages-extra:any")).rejects.toThrow(/fixture evaluated/)
  })

  it("shares one load across path spellings and refuses undiscovered files", async () => {
    await write("BUILD.ts", "export const value = 1\n")
    const workspace = await Workspace.make(root, root)
    const loaded = workspace.loadBuild("BUILD.ts")
    expect(workspace.loadBuild(NodePath.join(root, "BUILD.ts"))).toBe(loaded)
    expect((await loaded).targets.size).toBe(0)
    expect(() => workspace.loadBuild("absent/BUILD.ts")).toThrow("BUILD.ts is not discoverable: absent/BUILD.ts")
    expect(() => workspace.loadBuild("../BUILD.ts")).toThrow(/target source is outside workspace/)
  })

  it("reports a BUILD.ts removed after discovery", async () => {
    await write("BUILD.ts", "export {}\n")
    const workspace = await Workspace.make(root, root)
    await Fs.rm(NodePath.join(root, "BUILD.ts"))
    await expect(workspace.loadBuild("BUILD.ts")).rejects.toThrow("BUILD.ts no longer exists: BUILD.ts")
  })

  it("refuses one target value exported under two names", async () => {
    await write("BUILD.ts", `${build("one")}export const two = one\n`)
    await expect((await Workspace.make(root, root)).targets("//:one"))
      .rejects.toThrow("one target value is exported under both //:one and //:two")
  })

  it("reconciles a re-evaluated declaration only while it is unambiguous", async () => {
    await write("BUILD.ts", build("lint"))
    const target = await only(await Workspace.make(root, root), "//:lint")
    await write("BUILD.ts", `${build("renamed")}// edited\n`)
    expect(await (await Workspace.make(root, root)).label(target)).toBe("//:renamed")
    await write("BUILD.ts", build("first", "second"))
    await expect((await Workspace.make(root, root)).label(target)).rejects.toThrow(/could not derive a label for/)
  })

  it("refuses to label a target from another workspace", async () => {
    await write("one/BUILD.ts", build("lint"))
    await write("two/keep.txt", "")
    const target = await only(await Workspace.make(NodePath.join(root, "one")), "//:lint")
    await expect((await Workspace.make(NodePath.join(root, "two"))).label(target))
      .rejects.toThrow(/target source is outside workspace/)
  })
})

describe("declared input expansion", () => {
  it("re-expands files from their package and rejects inputs it did not produce", async () => {
    await write("packages/a/BUILD.ts", build("lint"))
    await write("packages/a/data.txt", "before\n")
    const workspace = await Workspace.make(root, root)
    const target = await only(workspace, "//packages/a:lint")
    const inputs = await workspace.expandInputs(target, [declared({ _tag: "File", path: "data.txt" })], [])
    expect(inputs[0]?.files.map((file) => file.path)).toEqual(["packages/a/data.txt"])
    expect(await workspace.reexpandInputs(inputs)).toEqual(inputs)
    await write("packages/a/data.txt", "after\n")
    const updated = await workspace.reexpandInputs(inputs)
    expect(updated[0]?.files.map((file) => file.path)).toEqual(["packages/a/data.txt"])
    expect(updated[0]?.digest).not.toBe(inputs[0]?.digest)
    await expect(workspace.reexpandInputs(inputs.map((input) => ({ ...input }))))
      .rejects.toThrow("expanded input did not originate from this workspace")
  })

  it("measures replayable host state as no files", async () => {
    await write("BUILD.ts", build("lint"))
    await write(".flows/entry.json", "{}\n")
    const workspace = await Workspace.make(root, root)
    const target = await only(workspace, "//:lint")
    const [input] = await workspace.expandInputs(target, [declared({ _tag: "File", path: ".flows/entry.json" })], [])
    expect(input).toMatchObject({ files: [], digest: Input.digestText("[]") })
  })

  it("digests a git diff from sorted, validated paths and its patch", async () => {
    await write("BUILD.ts", build("lint"))
    await write("src/a.ts", "export const a = 1\n")
    await write("src/b.ts", "export const b = 1\n")
    const workspace = await Workspace.make(root, root)
    const target = await only(workspace, "//:lint")
    const diff = [declared({ _tag: "GitDiff", base: "main" })]
    git.calls.length = 0
    git.reply = (args) => succeeded(args.includes("--binary") ? "patch" : "src/b.ts\0.flows/x\0src/a.ts\0")
    const [changed] = await workspace.expandInputs(target, diff, [])
    expect(changed?.files.map((file) => file.path)).toEqual(["src/a.ts", "src/b.ts"])
    expect(changed?.digest).toBe(Input.digestText(JSON.stringify({ patch: "patch", files: changed?.files })))
    expect(git.calls.at(-1)?.slice(-4)).toEqual(["main", "--", "src/a.ts", "src/b.ts"])

    git.calls.length = 0
    git.reply = () => succeeded("")
    const [unchanged] = await workspace.expandInputs(target, diff, [])
    expect(unchanged?.digest).toBe(Input.digestText(JSON.stringify({ patch: "", files: [] })))
    expect(git.calls).toHaveLength(1)

    git.reply = () => succeeded("../escape.ts\0")
    await expect(workspace.expandInputs(target, diff, [])).rejects.toThrow(/path the workspace cannot use/)
    git.reply = () => failed(128, "fatal: not a git repository")
    await expect(workspace.expandInputs(target, diff, [])).rejects.toThrow(/not a git repository/)
  })
})
