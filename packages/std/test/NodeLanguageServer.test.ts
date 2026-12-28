import * as ChildProcessSpawner from "@smthrs/kernel/ChildProcessSpawner"
import { type Cause, Effect, Fiber, PlatformError, Queue, Sink, Stream } from "effect"
import type * as ChildProcess from "effect/unstable/process/ChildProcess"
import { ExitCode, makeHandle, ProcessId } from "effect/unstable/process/ChildProcessSpawner"
import { describe, expect, it } from "vitest"
import * as LanguageServer from "../src/LanguageServer.ts"
import * as Lsp from "../src/Lsp.ts"
import * as NodeLanguageServer from "../src/NodeLanguageServer.ts"

const decodeFrame = (frame: Uint8Array): Readonly<Record<string, unknown>> => {
  const text = new TextDecoder().decode(frame)
  return JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)) as Readonly<Record<string, unknown>>
}

const encodeFrame = (value: unknown): Uint8Array => {
  const body = new TextEncoder().encode(JSON.stringify(value))
  const header = new TextEncoder().encode(`Content-Length: ${body.byteLength}\r\n\r\n`)
  const frame = new Uint8Array(header.length + body.length)
  frame.set(header)
  frame.set(body, header.length)
  return frame
}

const connect = Effect.gen(function*() {
  const input = yield* Queue.unbounded<Uint8Array>()
  const output = yield* Queue.unbounded<Uint8Array, Cause.Done | PlatformError.PlatformError>()
  const spawner = ChildProcessSpawner.makeNoop({
    spawn: (command) =>
      Effect.gen(function*() {
        const standard = command as ChildProcess.StandardCommand
        expect(standard.command).toBe("typescript-language-server")
        expect(standard.args).toEqual(["--stdio"])
        expect(standard.options.cwd).toBe("/workspace")
        const stdinConfig = standard.options.stdin as ChildProcess.StdinConfig
        expect(Stream.isStream(stdinConfig.stream)).toBe(true)
        expect(stdinConfig.endOnDone).toBe(false)
        const stdin = stdinConfig.stream as Stream.Stream<Uint8Array>
        yield* stdin.pipe(
          Stream.runForEach((bytes) => Queue.offer(input, bytes).pipe(Effect.asVoid)),
          Effect.forkScoped({ startImmediately: true })
        )
        return makeHandle({
          pid: ProcessId(1),
          exitCode: Effect.succeed(ExitCode(0)),
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.fromQueue(output),
          stderr: Stream.empty,
          all: Stream.fromQueue(output),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void)
        })
      })
  })
  const opening = yield* NodeLanguageServer.make({
    command: "typescript-language-server",
    args: ["--stdio"],
    cwd: "/workspace"
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.forkScoped)
  const read = Queue.take(input).pipe(Effect.map(decodeFrame))
  const write = (message: unknown) => Queue.offer(output, encodeFrame(message))
  const initialize = yield* read
  expect(initialize.method).toBe("initialize")
  yield* write({ jsonrpc: "2.0", id: initialize.id, result: { capabilities: {} } })
  const server = yield* Fiber.join(opening)
  expect((yield* read).method).toBe("initialized")
  return { server, read, write, output }
})

describe("NodeLanguageServer", () => {
  it("preserves a pending hover while answering server requests on the same pipe", async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { server, read, write, output } = yield* connect
        const hover = yield* Lsp.run({
          operation: "hover",
          path: "/workspace/a.ts",
          line: 2,
          character: 3
        }).pipe(Effect.provideService(LanguageServer.LanguageServer, server), Effect.forkScoped)
        const request = yield* read
        expect(request).toMatchObject({
          method: "textDocument/hover",
          params: { position: { line: 1, character: 2 } }
        })
        yield* write({ jsonrpc: "2.0", method: "window/logMessage", params: { type: 3, message: "ready" } })
        const ids = [request.id, "server-1"]
        for (const id of ids) {
          yield* write({ jsonrpc: "2.0", id, method: "workspace/configuration", params: { items: [] } })
        }
        const response = encodeFrame({ jsonrpc: "2.0", id: request.id, result: { contents: "hover result" } })
        yield* Queue.offer(output, response.slice(0, -1))
        yield* Queue.offer(output, response.slice(-1))
        expect((yield* Fiber.join(hover)).result).toEqual({ contents: "hover result" })
        for (const id of ids) {
          expect(yield* read).toEqual({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } })
        }
      }))
    )
  })

  it("accepts a null result and reports a JSON-RPC error on the next call", async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { server, read, write } = yield* connect
        const first = yield* Effect.forkScoped(server.workspaceSymbols("first"))
        const { id } = yield* read
        yield* write({ jsonrpc: "2.0", id })
        yield* write({ jsonrpc: "2.0", id, result: "invalid", error: { code: -32603, message: "Internal error" } })
        yield* write({ jsonrpc: "2.0", id, result: null })
        expect(yield* Fiber.join(first)).toBeNull()
        const second = yield* Effect.forkScoped(Effect.flip(server.workspaceSymbols("second")))
        yield* write({ jsonrpc: "2.0", id: (yield* read).id, error: { code: -32603, message: "Internal error" } })
        expect(yield* Fiber.join(second)).toMatchObject({ code: "request_failed" })
      }))
    )
  })

  it.each(["closed", "failed"])("fails pending and later requests after stdout has %s", async (reason) => {
    const errors = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { server, read, output } = yield* connect
        const call = Effect.flip(server.workspaceSymbols("symbol"))
        const pending = yield* Effect.forkScoped(Effect.all([call, call], { concurrency: 2 }))
        yield* read
        yield* read
        if (reason === "closed") {
          yield* Queue.end(output)
        } else {
          const error = PlatformError.systemError({ _tag: "Unknown", module: "ChildProcess", method: "stdout" })
          yield* Queue.fail(output, error)
        }
        return [...(yield* Fiber.join(pending)), yield* call]
      }))
    )
    for (const error of errors) {
      expect(error).toMatchObject({ code: "request_failed", message: `Language server output stream ${reason}` })
    }
  })
})
