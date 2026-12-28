import type { Cause } from "effect"
import { Effect, Fiber, Queue, Sink, Stream } from "effect"
import { ChildProcessSpawner, make, makeHandle, ProcessId } from "effect/unstable/process/ChildProcessSpawner"
import { describe, expect, it } from "vitest"
import * as StdioTransport from "../src/internal/StdioTransport.ts"

const connect = (stdin: Sink.Sink<void, Uint8Array>, stdout: Stream.Stream<Uint8Array>) => {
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
  return StdioTransport.connect({ server: "fixture", command: "unused", args: [] }).pipe(
    Effect.provideService(ChildProcessSpawner, make(() => Effect.succeed(handle)))
  )
}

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
        const input = yield* Queue.unbounded<Uint8Array>()
        const output = yield* Queue.unbounded<Uint8Array>()
        const stdin = Sink.forEach((frame: Uint8Array) => Effect.asVoid(Queue.offer(input, frame)))
        const transport = yield* connect(stdin, Stream.fromQueue(output))
        const call = transport.request("tools/list")
        const first = yield* Effect.forkScoped(call)
        yield* Queue.take(input)
        yield* Fiber.interrupt(first)
        const next = yield* Effect.forkScoped(call)
        yield* Queue.take(input)
        const replies = `{"jsonrpc":"2.0","id":1,"result":"late"}\n{"jsonrpc":"2.0","id":2,"result":"current"}\n`
        yield* Queue.offer(output, new TextEncoder().encode(replies))
        return yield* Fiber.join(next)
      })).pipe(Effect.timeout("2 seconds"))
    )
    expect(result).toBe("current")
  })
})
