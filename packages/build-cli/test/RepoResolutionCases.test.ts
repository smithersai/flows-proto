/**
 * These tests cover child query failures, kind mirroring,
 * git state keys, and execution failures. Child processes are in-memory fakes,
 * and target accessors read plain fixtures, so nothing touches the host.
 */
import type * as Target from "@smthrs/targets/Target"
import { EventEmitter } from "node:events"
import * as NodePath from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type * as PackageIndex from "../src/PackageIndex.ts"
import * as RepoResolution from "../src/RepoResolution.ts"

const { spawn } = vi.hoisted(() => ({
  spawn: vi.fn<(command: string, args: ReadonlyArray<string>, options: object) => FakeChild>()
}))

vi.mock("node:child_process", () => ({ default: { spawn }, spawn }))
vi.mock("@smthrs/targets/RepoTarget", () => ({
  attrsOf: (target: { readonly attrs: unknown }) => target.attrs
}))
vi.mock("@smthrs/targets/Target", () => ({
  metadata: (target: { readonly metadata: unknown }) => target.metadata
}))

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly kill = vi.fn((_signal: string) => true)
  readonly pid: number | undefined

  constructor(pid?: number | undefined) {
    super()
    this.pid = pid
  }
}

interface Outcome {
  readonly code?: number | null
  readonly error?: Error
  readonly stdout?: string | ReadonlyArray<Buffer>
  readonly stderr?: string
}

const root = NodePath.resolve("/virtual-workspace")
const childRoot = NodePath.join(root, "repos", "child")
const tailLength = 8 * 1024

const indexOf = (workspace: object): PackageIndex.PackageIndex =>
  ({ root, workspace }) as unknown as PackageIndex.PackageIndex
const index = indexOf({ repos: { child: { path: "repos/child" } } })

const makeTarget = (
  target: string,
  kinds: ReadonlyArray<string>,
  dependencies: ReadonlyArray<Target.AnyTarget> = [],
  attrs: object = {}
): Target.AnyTarget => ({ attrs, metadata: { target, kinds, dependencies } }) as unknown as Target.AnyTarget

const repoTarget = (
  repo: string | { readonly path: string } = "child",
  args?: ReadonlyArray<string>
): Target.AnyTarget =>
  makeTarget("Repo.Target", ["run"], [], { repo, label: "//:test", ...(args === undefined ? {} : { args }) })

const resolution: RepoResolution.Resolution = {
  repoName: "child",
  repoPath: "repos/child",
  absolutePath: childRoot,
  label: "//:test",
  args: ["--shard", "1"],
  kinds: ["test"],
  refusal: undefined,
  externalLabel: "@child//:test"
}

/** Queues a child that stays open until the test emits its events. */
const pending = (pid?: number): FakeChild => {
  const child = new FakeChild(pid)
  spawn.mockReturnValueOnce(child)
  return child
}

/** Queues a child that reports one outcome once its listeners are attached. */
const respond = (outcome: Outcome): FakeChild => {
  const child = new FakeChild()
  spawn.mockImplementationOnce(() => {
    queueMicrotask(() => {
      const chunks = typeof outcome.stdout === "string" ? [Buffer.from(outcome.stdout)] : outcome.stdout ?? []
      for (const chunk of chunks) child.stdout.emit("data", chunk)
      if (outcome.stderr !== undefined) child.stderr.emit("data", Buffer.from(outcome.stderr))
      if (outcome.error !== undefined) child.emit("error", outcome.error)
      child.emit("close", outcome.code === undefined ? 0 : outcome.code)
    })
    return child
  })
  return child
}

const rows = (...kinds: ReadonlyArray<string>): string =>
  JSON.stringify({ targets: [{ label: "//:other", kinds: ["docs"] }, { label: "//:test", kinds }] })

const resolveFresh = (target = repoTarget(), signal?: AbortSignal): Promise<RepoResolution.Resolution> =>
  RepoResolution.resolve(index, target, new Map(), signal)

beforeEach(() => {
  spawn.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("repository target resolution", () => {
  it("queries the child through this CLI and returns the matching row", async () => {
    respond({ stdout: rows("build", "test") })
    expect(await resolveFresh(repoTarget("child", ["--shard", "1"]))).toEqual({
      ...resolution,
      kinds: ["build", "test"]
    })
    expect(RepoResolution.buildCliPath).toBe(NodePath.resolve(import.meta.dirname, "../src/main.js"))
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [RepoResolution.buildCliPath, "query", "//:test", "--workspace", childRoot, "--format", "json"],
      expect.objectContaining({ cwd: childRoot })
    )
  })

  it("maps a repository declaration back to its workspace name", async () => {
    respond({ stdout: rows("lint") })
    expect(await resolveFresh(repoTarget({ path: "repos/child" }))).toMatchObject({
      repoName: "child",
      externalLabel: "@child//:test",
      args: [],
      kinds: ["lint"]
    })
  })

  it.each([
    ["name", "ghost", "ghost", "ghost"],
    ["declaration", { path: "elsewhere" }, "unknown", "elsewhere"]
  ])("refuses an undeclared repository %s without spawning", async (_case, repo, repoName, repoPath) => {
    for (const candidate of [index, indexOf({})]) {
      expect(await RepoResolution.resolve(candidate, repoTarget(repo), new Map())).toEqual({
        repoName,
        repoPath,
        absolutePath: root,
        label: "//:test",
        args: [],
        kinds: [],
        refusal: `Repo.Target repository "${repoPath}" is not declared in Workspace repos`,
        externalLabel: `@${repoName}//:test`
      })
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each<[string, Outcome, string]>([
    ["stderr first", { code: 2, stdout: "ignored", stderr: " bad workspace \n" }, "bad workspace"],
    ["stdout when stderr is blank", { code: 2, stdout: "bad label\n", stderr: "\n" }, "bad label"],
    ["the exit code when silent", { code: null }, "exit -1"],
    ["a bounded tail", { code: 1, stderr: `dropped${"x".repeat(tailLength)}` }, "x".repeat(tailLength)]
  ])("reports a failed query with %s", async (_case, outcome, detail) => {
    respond(outcome)
    expect(await resolveFresh()).toMatchObject({
      kinds: [],
      refusal: `child repository @child refused //:test: ${detail}`
    })
  })

  it.each([
    ["a null document", "null"],
    ["no targets", "{}"],
    ["non-array targets", "{\"targets\":{}}"],
    ["no matching row", "{\"targets\":[null,\"//:test\",{\"label\":\"//:other\",\"kinds\":[\"test\"]}]}"],
    ["a row without kinds", "{\"targets\":[{\"label\":\"//:test\"}]}"],
    ["an unknown kind", rows("test", "deploy")],
    ["a non-string kind", "{\"targets\":[{\"label\":\"//:test\",\"kinds\":[1]}]}"]
  ])("refuses query output with %s", async (_case, stdout) => {
    respond({ stdout })
    expect(await resolveFresh()).toMatchObject({
      kinds: [],
      refusal: "child repository @child query returned no valid target row for //:test"
    })
  })

  it("reduces malformed JSON and spawn errors to refusals", async () => {
    respond({ stdout: "not json" })
    expect((await resolveFresh()).refusal).toMatch(/^child repository @child could not query \/\/:test: .*JSON/)
    respond({ error: new Error("spawn ENOENT") })
    expect((await resolveFresh()).refusal).toBe("child repository @child could not query //:test: spawn ENOENT")
  })

  it("kills a child whose combined output exceeds the limit", async () => {
    const child = respond({ stdout: [Buffer.alloc(1024 * 1024, " ")], stderr: "x" })
    expect((await resolveFresh()).refusal).toBe(
      "child repository @child could not query //:test: child CLI output exceeds 1048576 bytes"
    )
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
  })

  it.each([
    ["the abort reason", "operator stop", "operator stop"],
    ["a default message", null, "child process aborted"]
  ])("kills an aborted query and reports %s", async (_case, reason, message) => {
    const controller = new AbortController()
    const child = pending()
    const result = resolveFresh(repoTarget(), controller.signal)
    controller.abort(reason)
    child.stdout.emit("data", Buffer.from(rows("test")))
    child.emit("close", 0)
    expect(await result).toMatchObject({
      kinds: [],
      refusal: `child repository @child could not query //:test: ${message}`
    })
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
  })

  it("memoizes by target identity within one cache", async () => {
    const cache: RepoResolution.ResolutionCache = new Map()
    const target = repoTarget()
    respond({ stdout: rows("test") })
    const first = RepoResolution.resolve(index, target, cache)
    expect(RepoResolution.resolve(index, target, cache)).toBe(first)
    await first
    respond({ stdout: rows("build") })
    expect((await RepoResolution.resolve(index, repoTarget(), cache)).kinds).toEqual(["build"])
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it("mirrors child kinds through nested aliases only", async () => {
    respond({ stdout: rows("docs") })
    const alias = makeTarget("Alias", ["run"], [makeTarget("Alias", ["run"], [repoTarget()])])
    expect(await RepoResolution.effectiveKinds(index, alias, new Map())).toEqual(["docs"])
    const ordinary = makeTarget("Shell.Test", ["test"], [repoTarget()])
    expect(await RepoResolution.effectiveKinds(index, ordinary, new Map())).toEqual(["test"])
    expect(await RepoResolution.effectiveKinds(index, makeTarget("Alias", ["build"]), new Map())).toEqual(["build"])
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})

describe("child git state", () => {
  it("reads a clean commit with direct git arguments", async () => {
    respond({ stdout: "abc123\n" })
    respond({})
    expect(await RepoResolution.gitState(resolution)).toEqual({ head: "abc123", dirty: false, status: "" })
    const options = expect.objectContaining({ cwd: childRoot })
    expect(spawn).toHaveBeenNthCalledWith(1, "git", ["-C", childRoot, "rev-parse", "HEAD"], options)
    expect(spawn).toHaveBeenNthCalledWith(2, "git", ["-C", childRoot, "status", "--porcelain"], options)
  })

  it("preserves dirty status text split inside a UTF-8 character", async () => {
    const status = "?? é\n"
    const bytes = Buffer.from(status)
    respond({ stdout: "abc123\n" })
    respond({ stdout: [bytes.subarray(0, 4), bytes.subarray(4)] })
    expect(await RepoResolution.gitState(resolution)).toEqual({ head: "abc123", dirty: true, status })
  })

  it("rejects failed HEAD and status reads with their diagnostics", async () => {
    respond({ code: 128, stderr: "fatal: no commit" })
    await expect(RepoResolution.gitState(resolution)).rejects.toThrow(
      "could not read child repository HEAD: fatal: no commit"
    )
    expect(spawn).toHaveBeenCalledTimes(1)
    respond({ stdout: "abc123\n" })
    respond({ code: 1, stdout: "index unreadable" })
    await expect(RepoResolution.gitState(resolution)).rejects.toThrow(
      "could not read child repository status: index unreadable"
    )
  })
})

describe("child target execution", () => {
  it("forwards options, streams both pipes, and ignores a late abort", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true)
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const kill = vi.spyOn(process, "kill").mockReturnValue(true)
    const controller = new AbortController()
    const child = pending(4242)
    const done = RepoResolution.execute(resolution, { write: true, plan: true, signal: controller.signal })
    const [out, err] = [Buffer.from("built"), Buffer.from("warning")]
    child.stdout.emit("data", out)
    child.stderr.emit("data", err)
    child.emit("close", 0)
    await expect(done).resolves.toBeUndefined()
    controller.abort()
    expect(stdout).toHaveBeenCalledWith(out)
    expect(stderr).toHaveBeenCalledWith(err)
    expect(kill).not.toHaveBeenCalled()
    expect(child.kill).not.toHaveBeenCalled()
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [RepoResolution.buildCliPath, "//:test", "--workspace", childRoot, "--write", "--plan", "--shard", "1"],
      expect.objectContaining({
        cwd: childRoot,
        detached: true,
        env: expect.objectContaining({ SMTHRS_REPO_CHILD: "1" })
      })
    )
  })

  it.each<[string, number | null, string, number, string]>([
    ["trimmed stderr", 3, "boom\n", 3, "boom"],
    ["no stderr after a signal", null, "", -1, ""],
    ["a bounded stderr tail", 1, `dropped${"x".repeat(tailLength)}`, 1, "x".repeat(tailLength)]
  ])("rejects a failed child with %s", async (_case, code, output, exitCode, stderrTail) => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true)
    respond({ code, stderr: output })
    const failure = await RepoResolution.execute(resolution).catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(RepoResolution.ExecutionError)
    expect(failure).toMatchObject({
      name: "RepoTargetExecutionError",
      code: "repo_target_failed",
      exitCode,
      stderrTail,
      message: `child target @child//:test failed with exit ${exitCode}${stderrTail === "" ? "" : `\n${stderrTail}`}`
    })
  })

  it("rejects with the original spawn error", async () => {
    const error = new Error("spawn EACCES")
    respond({ error })
    await expect(RepoResolution.execute(resolution)).rejects.toBe(error)
  })

  it("kills the process group when the signal is already aborted", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true)
    const reason = new Error("cancelled")
    const child = pending(4242)
    await expect(RepoResolution.execute(resolution, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
    expect(kill).toHaveBeenCalledExactlyOnceWith(-4242, "SIGKILL")
    expect(child.kill).not.toHaveBeenCalled()
  })

  it.each([
    ["group signals fail", 4242, 1],
    ["the child has no pid", undefined, 0]
  ])("kills the child directly when %s", async (_case, pid, groupAttempts) => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH")
    })
    const controller = new AbortController()
    const child = pending(pid)
    const done = RepoResolution.execute(resolution, { signal: controller.signal })
    controller.abort(null)
    await expect(done).rejects.toThrow("child target aborted")
    expect(kill).toHaveBeenCalledTimes(groupAttempts)
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
  })
})
