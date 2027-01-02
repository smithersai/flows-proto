import type { Cause } from "effect"
import { Effect, Fiber, Queue, Sink, Stream } from "effect"
import { ChildProcessSpawner, make, makeHandle, ProcessId } from "effect/unstable/process/ChildProcessSpawner"
import { describe, expect, it } from "vitest"
import type { Outbound } from "../src/internal/Rpc.ts"
import * as StdioTransport from "../src/internal/StdioTransport.ts"
import * as McpClient from "../src/McpClient.ts"

const options = { server: "fixture", command: "unused", args: [] }

const spawner = (stdin: Sink.Sink<void, Uint8Array>, stdout: Stream.Stream<Uint8Array>) => {
  const handle = makeHandle({
    pid: ProcessId(1),
    exitCode: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    stdin,
    stdout,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void)
  })
  return make(() => Effect.succeed(handle))
}

const connect = (stdin: Sink.Sink<void, Uint8Array>, stdout: Stream.Stream<Uint8Array>) =>
  StdioTransport.connect(options).pipe(Effect.provideService(ChildProcessSpawner, spawner(stdin, stdout)))

const openPipes = Effect.gen(function*() {
  const input = yield* Queue.unbounded<Uint8Array>()
  const output = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const stdin = Sink.forEach((frame: Uint8Array) => Effect.asVoid(Queue.offer(input, frame)))
  const service = spawner(stdin, Stream.fromQueue(output))
  const read = Effect.map(Queue.take(input), (frame) => JSON.parse(new TextDecoder().decode(frame)) as Outbound)
  const requestId = (method: string, params?: unknown) =>
    Effect.map(read, (frame) => {
      const payload = params === undefined ? {} : { params }
      expect(frame).toStrictEqual({ jsonrpc: "2.0", id: expect.any(Number), method, ...payload })
      return frame.id!
    })
  const send = (message: unknown) => Queue.offer(output, new TextEncoder().encode(JSON.stringify(message) + "\n"))
  return { service, read, requestId, send, output }
})

const openTransport = Effect.gen(function*() {
  const pipes = yield* openPipes
  const transport = yield* StdioTransport.connect(options).pipe(
    Effect.provideService(ChildProcessSpawner, pipes.service)
  )
  return { ...pipes, transport }
})

const replies = [
  { call: "left", body: { result: false } },
  { call: "right", body: { result: null } },
  { call: "left", body: { error: { code: -32000, message: "left failed" } } },
  { call: "right", body: { error: { code: -32001, message: "right failed" } } }
] as const

type Reply = typeof replies[number]

// Every ordered subset, including the empty trace. Each stopping point represents stdout EOF.
function* traces(remaining: ReadonlyArray<Reply>): Generator<ReadonlyArray<Reply>> {
  yield []
  for (const event of remaining) {
    for (const tail of traces(remaining.filter((other) => other !== event))) yield [event, ...tail]
  }
}

// The model works on logical calls, independent of wire IDs, queues and scheduling.
const expectedOutcome = (trace: ReadonlyArray<Reply>, call: Reply["call"]) => {
  const first = trace.find((event) => event.call === call)?.body
  if (!first) return { code: "connection_closed", server: "fixture", message: "MCP server \"fixture\" stdout closed" }
  if ("error" in first) return { code: "tool_failed", server: "fixture", message: first.error.message }
  return { result: first.result }
}

const runTrace = (trace: ReadonlyArray<Reply>) =>
  Effect.scoped(Effect.gen(function*() {
    const { requestId, send, output, transport } = yield* openTransport
    // Observe both writes before releasing any response, without assuming a particular ID allocator.
    const start = (method: string) =>
      Effect.gen(function*() {
        const fiber = yield* Effect.forkScoped(Effect.match(transport.request(method), {
          onFailure: ({ code, server, message }) => ({ code, server, message }),
          onSuccess: (result) => ({ result })
        }))
        return { fiber, id: yield* requestId(method) }
      })
    const left = yield* start("left")
    const right = yield* start("right")
    expect(left.id).not.toBe(right.id)
    const calls = { left, right }
    for (const { call, body } of trace) {
      yield* send({ jsonrpc: "2.0", id: calls[call].id, ...body })
    }
    yield* Queue.end(output)
    return [yield* Fiber.join(left.fiber), yield* Fiber.join(right.fiber)]
  })).pipe(Effect.timeout("2 seconds"))

describe("StdioTransport reply correlation", () => {
  it("settles each pending call with its first reply, or connection_closed at EOF", async () => {
    const checked = new Set<string>()
    for (const trace of traces(replies)) {
      const actual = await Effect.runPromise(runTrace(trace))
      const label = JSON.stringify(trace)
      expect(actual, label).toStrictEqual([expectedOutcome(trace, "left"), expectedOutcome(trace, "right")])
      checked.add(label)
    }
    expect(checked.size).toBe(65) // 1 + 4 + 12 + 24 + 24
  })

  it("ignores colliding server requests and string IDs across byte-split UTF-8 and CRLF", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { requestId, output, transport } = yield* openTransport
        const call = yield* Effect.forkScoped(transport.request("tools/call"))
        const id = yield* requestId("tools/call")
        const lines = [
          { jsonrpc: "2.0", id, method: "ping" },
          { jsonrpc: "2.0", id: String(id), result: "wrong type" },
          { jsonrpc: "2.0", id, result: "café 🌍\r\n東京" }
        ]
        const bytes = new TextEncoder().encode(lines.map((line) => JSON.stringify(line) + "\r\n").join(""))
        for (const byte of bytes) yield* Queue.offer(output, Uint8Array.of(byte))
        return yield* Fiber.join(call)
      })).pipe(Effect.timeout("2 seconds"))
    )
    expect(result).toBe("café 🌍\r\n東京")
  })
})

describe("McpClient over stdio", () => {
  it("sends initialized without an ID before listing tools and keeps the catalog after list_changed", async () => {
    const content = [{ type: "text", text: "first" }, { type: "image", mimeType: "image/png", data: "AQI=" }]
    const results = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { service, read, requestId, send } = yield* openPipes
        const session = yield* Effect.forkScoped(
          McpClient.connect(options).pipe(Effect.provideService(ChildProcessSpawner, service))
        )
        const init = yield* requestId("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "flows", version: expect.any(String) }
        })
        yield* send({ jsonrpc: "2.0", id: init, result: { protocolVersion: "2025-06-18", capabilities: {} } })
        expect(yield* read).toStrictEqual({ jsonrpc: "2.0", method: "notifications/initialized" })
        const list = yield* requestId("tools/list", {})
        yield* send({ jsonrpc: "2.0", id: list, result: { tools: [{ name: "render" }] } })
        const client = yield* Fiber.join(session)

        const args = { title: "a\nb", layers: [false, null, { opacity: 0 }] }
        const start = Effect.gen(function*() {
          const fiber = yield* Effect.forkScoped(client.callTool("render", args))
          const id = yield* requestId("tools/call", { name: "render", arguments: args })
          return { fiber, id }
        })
        const first = yield* start
        yield* send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
        yield* send({ jsonrpc: "2.0", id: first.id, result: { content, isError: "true" } })
        const rendered = yield* Fiber.join(first.fiber)
        const second = yield* start
        yield* send({ jsonrpc: "2.0", id: second.id, result: null })
        return { rendered, fallback: yield* Fiber.join(second.fiber), tools: client.tools }
      })).pipe(Effect.timeout("2 seconds"))
    )
    expect(results).toStrictEqual({
      rendered: { content, isError: false },
      fallback: { content: [], isError: false },
      tools: [{ name: "render", description: undefined, inputSchema: { type: "object" } }]
    })
  })
})

describe("StdioTransport lifecycle", () => {
  it.each(["stdout", "stdin"])("fails pending and later sends when %s closes", async (pipe) => {
    const errors = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const output = yield* Queue.unbounded<Uint8Array, Cause.Done>()
        let writes = 0
        const stdin = Sink.forEachWhile((_frame: Uint8Array) =>
          Effect.gen(function*() {
            if (++writes < 2) return true
            if (pipe === "stdin") return false
            yield* Queue.end(output)
            return true
          })
        )
        const transport = yield* connect(stdin, Stream.fromQueue(output))
        const call = Effect.flip(transport.request("tools/list"))
        const pending = yield* Effect.all([call, call], { concurrency: 2 })
        const later = yield* call
        const notification = yield* Effect.flip(transport.notify("notifications/initialized"))
        return [...pending, later, notification]
      })).pipe(Effect.timeout("2 seconds"))
    )
    for (const error of errors) {
      expect(error).toMatchObject({ code: "connection_closed", server: "fixture" })
      expect(error.message).toContain(`${pipe} closed`)
    }
  })

  it("rejects notifications after scope closure", async () => {
    const transport = await Effect.runPromise(Effect.scoped(connect(Sink.drain, Stream.never)))
    const error = await Effect.runPromise(Effect.flip(transport.notify("notifications/initialized")))
    expect(error.code).toBe("connection_closed")
  })

  it("keeps serving requests after one caller is interrupted", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { requestId, output, transport } = yield* openTransport
        const call = transport.request("tools/list")
        const first = yield* Effect.forkScoped(call)
        const previousId = yield* requestId("tools/list")
        yield* Fiber.interrupt(first)
        const next = yield* Effect.forkScoped(call)
        const currentId = yield* requestId("tools/list")
        const late = { jsonrpc: "2.0", id: previousId, result: "late" }
        const current = { jsonrpc: "2.0", id: currentId, result: "current" }
        yield* Queue.offer(output, new TextEncoder().encode(`${JSON.stringify(late)}\n${JSON.stringify(current)}\n`))
        return yield* Fiber.join(next)
      })).pipe(Effect.timeout("2 seconds"))
    )
    expect(result).toBe("current")
  })
})
