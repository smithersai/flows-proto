import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { Jj } from "../src/Jj.ts"
import * as NodeJj from "../src/node/NodeJj.ts"

const spawn = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ spawn }))

const run = <A, E>(use: (jj: Jj) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.provide(Effect.flatMap(Jj, use), NodeJj.layer))

const child = (output: string, exitCode = 0) => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const process = Object.assign(new EventEmitter(), { stdout, stderr, exitCode })
  queueMicrotask(() => {
    const stream = exitCode === 0 ? stdout : stderr
    for (const byte of Buffer.from(output)) stream.write(Uint8Array.of(byte))
    stdout.end()
    stderr.end()
    process.emit("close", exitCode)
  })
  return process
}

const color = "--color=never"
const log = [color, "log", "-r", "@", "--no-graph", "-T", "change_id.short()"]
const fresh = [color, "new", "--quiet"]
const commands = () => spawn.mock.calls.map((call) => call[1])

describe("NodeJj process handling", () => {
  beforeEach(() => {
    spawn.mockReset()
    spawn.mockImplementation((_command: string, args: ReadonlyArray<string>) =>
      child(args.includes("log") ? "qpvuntsm\n" : "")
    )
  })

  it("keeps the existing description and never requests an editor without a message", async () => {
    expect(await run((jj) => jj.snapshot())).toEqual({ changeId: "qpvuntsm" })
    expect(commands()).toEqual([log, fresh])
  })

  it.each(["", "two\nlines", "-leading dash"])("passes the message intact: %j", async (message) => {
    expect(await run((jj) => jj.snapshot(message))).toEqual({ changeId: "qpvuntsm" })
    expect(commands()).toEqual([[color, "describe", `--message=${message}`, "--quiet"], log, fresh])
  })

  it("keeps option-like workspace names, paths and revisions as values", async () => {
    await run((jj) => jj.workspaceAdd("-lane", "-path", "-base"))
    await run((jj) => jj.workspaceAdd("-other", "-target"))
    await run((jj) => jj.workspaceForget("-lane"))
    await run((jj) => jj.restore("-base"))
    await run((jj) => jj.diff("-base", "-head"))
    expect(commands()).toEqual([
      [color, "workspace", "add", "--name=-lane", "--revision=-base", "--", "-path"],
      [color, "workspace", "add", "--name=-other", "--", "-target"],
      [color, "workspace", "forget", "--", "-lane"],
      [color, "restore", "--from=-base"],
      [color, "diff", "--from=-base", "--to=-head", "--git"]
    ])
  })

  it.each([
    ["Error: Revision 'conflict-fix' doesn't exist", "invalid_ref"],
    ["Error: Failed to parse revset: conflict with another revision", "invalid_ref"],
    ["Error: Could not update conflict.txt", "unknown"],
    ["Error: would leave conflicts in note.txt", "conflict"]
  ])("classifies the diagnostic %s as %s", async (message, code) => {
    spawn.mockImplementationOnce(() => child(message, 1))
    expect(await run((jj) => Effect.flip(jj.status()))).toMatchObject({ code })
  })

  it("keeps split UTF-8 characters in successful output and failure messages", async () => {
    spawn.mockImplementationOnce(() => child("+café 🌐\n"))
    expect(await run((jj) => jj.diff("@-", "@"))).toBe("+café 🌐\n")
    spawn.mockImplementationOnce(() => child("Error: résumé 🌐\n", 1))
    expect(await run((jj) => Effect.flip(jj.status()))).toMatchObject({ message: "jj status: Error: résumé 🌐" })
  })

  it("reports synchronous launch failures before reading or advancing the snapshot", async () => {
    const cause = new TypeError("invalid argument")
    spawn.mockImplementationOnce(() => {
      throw cause
    })
    const failure = await run((jj) => Effect.flip(jj.snapshot("example")))
    expect(failure).toMatchObject({ _tag: "@smthrs/jj/JjError", code: "unknown", cause })
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["ENOENT", "not_installed", "jj: command not found on PATH"],
    ["EACCES", "unknown", "jj status: permission denied"]
  ])("keeps the asynchronous %s failure even when close follows", async (code, expected, message) => {
    const cause = Object.assign(new Error("permission denied"), { code })
    spawn.mockImplementationOnce(() => {
      const process = new EventEmitter()
      queueMicrotask(() => {
        process.emit("error", cause)
        process.emit("close", -1)
      })
      return process
    })
    expect(await run((jj) => Effect.flip(jj.status()))).toMatchObject({ code: expected, message, cause })
  })

  it("treats signal termination as failure and keeps a stdout-only diagnostic", async () => {
    spawn.mockImplementationOnce(() => {
      const stdout = new PassThrough()
      const process = Object.assign(new EventEmitter(), { stdout })
      queueMicrotask(() => {
        stdout.end("Error: Revision not found\n")
        process.emit("close", null, "SIGTERM")
      })
      return process
    })
    expect(await run((jj) => Effect.flip(jj.status()))).toMatchObject({
      code: "invalid_ref",
      message: "jj status: Error: Revision not found"
    })
  })

  // A process can exit before its stdio closes. Exercise the interval
  // directly, including on hosts without the POSIX shell fixtures.
  it.each([
    { name: "running", exitCode: null, signalCode: null, signals: 1 },
    { name: "exited", exitCode: 0, signalCode: null, signals: 0 },
    { name: "signaled", exitCode: null, signalCode: "SIGTERM", signals: 0 }
  ])("interrupts a $name child only while it is alive", async ({ exitCode, signalCode, signals }) => {
    const kill = vi.fn()
    const process = Object.assign(new EventEmitter(), { exitCode, signalCode, kill })
    spawn.mockReturnValueOnce(process)
    await run((jj) =>
      Effect.gen(function*() {
        const child = yield* Effect.forkChild(jj.status(), { startImmediately: true })
        expect(process.listenerCount("close")).toBe(1)
        yield* Fiber.interrupt(child)
      })
    )
    expect(kill).toHaveBeenCalledTimes(signals)
    if (signals) expect(kill).toHaveBeenCalledWith("SIGKILL")
    process.emit("close", exitCode, signalCode)
  })
})
