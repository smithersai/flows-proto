/**
 * Integration coverage against a real, separately-processed MCP server.
 *
 * The fixture is a small MCP server run through `node -e`. It keeps the OS
 * process boundary and real stdio timing while remaining deterministic and
 * offline, and exposes modes for protocol and lifecycle failures that an
 * in-memory process handle cannot faithfully reproduce.
 *
 * @since 0.1.0
 */
import { NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import * as McpClient from "../src/McpClient.ts"
import * as McpFlows from "../src/McpFlows.ts"

const execute = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)

const SERVER = String.raw`
const fs = require("node:fs")
const readline = require("node:readline")
const mode = process.argv[1] || "normal"
const closeMarker = process.argv[2]
const pending = []

if (closeMarker) {
  fs.writeFileSync(closeMarker + ".pid", String(process.pid))
  // Closing the client's pipes alone must not make this process exit.
  setInterval(() => {}, 1000)
  process.on("SIGTERM", () => {
    fs.writeFileSync(closeMarker, "closed")
    process.exit(0)
  })
}

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const succeed = (request, result) => send({ jsonrpc: "2.0", id: request.id, result })

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line)
  if (request.method === "initialize") {
    if (mode === "malformed-frames") {
      process.stdout.write("\nnot json\n42\n")
      send({ jsonrpc: "1.0", id: request.id, result: {} })
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
      send({ jsonrpc: "2.0", id: 999, result: {} })
    }
    succeed(request, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture" } })
    return
  }

  if (request.method === "tools/list") {
    if (mode === "list-not-array") {
      succeed(request, { notTools: [] })
      return
    }
    if (mode === "list-null-entry") {
      succeed(request, { tools: [{ name: "first" }, null] })
      return
    }
    if (mode === "list-no-name") {
      succeed(request, { tools: [{}] })
      return
    }
    if (mode === "list-empty-name") {
      succeed(request, { tools: [{ name: "" }] })
      return
    }
    const catalog = {
      tools: [
        {
          name: "add",
          description: "Adds two numbers",
          inputSchema: { type: "object", properties: { a: {}, b: {} } }
        },
        { name: "error", description: 42 }
      ]
    }
    succeed(request, catalog)
    return
  }

  if (request.method === "tools/call") {
    if (mode === "exit-mid-call") process.exit(0)
    if (mode === "hang") return
    if (request.params.name === "rpc-error") {
      send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "remote exploded" } })
      return
    }
    if (request.params.name === "error") {
      succeed(request, { content: "malformed content", isError: true })
      return
    }
    const result = {
      content: [{ type: "text", text: String(request.params.arguments.a + request.params.arguments.b) }],
      isError: false
    }
    if (mode === "reverse-pair") {
      pending.push({ request, result })
      if (pending.length === 2) {
        for (const pair of pending.splice(0).reverse()) succeed(pair.request, pair.result)
      }
      return
    }
    succeed(request, result)
  }
})
`

const connectNode = (mode = "normal", extraArgs: ReadonlyArray<string> = []) =>
  Effect.provide(
    McpClient.connect({
      server: mode,
      command: process.execPath,
      args: ["-e", SERVER, mode, ...extraArgs]
    }),
    NodeServices.layer
  )

// Windows libuv duplicates the stdin pipe and treats fs.closeSync(0) as
// a no-op. Close the actual read descriptor before returning the catalog.
// Keeping stdout open makes the first failed write the only close signal.
const CLOSE_INPUT = String.raw`
import json, os, sys, time

for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    if method == "notifications/initialized":
        continue
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {}}
    elif method == "tools/list":
        os.close(0)
        result = {"tools": [{"name": "add"}]}
    else:
        raise ValueError(method)
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
    if method == "tools/list":
        time.sleep(30)
        break
`

describe("McpClient against a real MCP server", () => {
  it("completes the handshake, ignores unrelated frames, and lists tools", async () => {
    const client = await execute(Effect.scoped(connectNode("malformed-frames")))
    expect(client.tools).toEqual([
      {
        name: "add",
        description: "Adds two numbers",
        inputSchema: { type: "object", properties: { a: {}, b: {} } }
      },
      { name: "error", description: undefined, inputSchema: { type: "object" } }
    ])
  })

  it("matches concurrent calls by id when the server replies in reverse order", async () => {
    const results = await execute(Effect.scoped(Effect.gen(function*() {
      const client = yield* connectNode("reverse-pair")
      return yield* Effect.all([
        client.callTool("add", { a: 2, b: 3 }),
        client.callTool("add", { a: 10, b: 7 })
      ], { concurrency: 2 })
    })))
    expect(results.map((result) => result.content)).toEqual([
      [{ type: "text", text: "5" }],
      [{ type: "text", text: "17" }]
    ])
  })

  it("calls tools and preserves ordinary MCP isError outcomes", async () => {
    const results = await execute(Effect.scoped(Effect.gen(function*() {
      const client = yield* connectNode()
      const added = yield* client.callTool("add", { a: 2, b: 3 })
      const failed = yield* client.callTool("error", {})
      return { added, failed }
    })))
    expect(results.added).toEqual({ content: [{ type: "text", text: "5" }], isError: false })
    expect(results.failed).toEqual({ content: [], isError: true })
  })

  it("maps a JSON-RPC error response to tool_failed", async () => {
    const error = await execute(Effect.scoped(Effect.gen(function*() {
      const client = yield* connectNode()
      return yield* Effect.flip(client.callTool("rpc-error", {}))
    })))
    expect(error).toMatchObject({ code: "tool_failed", message: "remote exploded", server: "normal" })
  })

  it.each([
    ["list-not-array", "tools/list did not return a tools array"],
    ["list-null-entry", "tools/list returned a tool with no name"],
    ["list-no-name", "tools/list returned a tool with no name"],
    ["list-empty-name", "tools/list returned a tool with no name"]
  ])("rejects a malformed catalog in %s mode", async (mode, message) => {
    const error = await execute(Effect.scoped(Effect.flip(connectNode(mode))))
    expect(error).toMatchObject({ code: "invalid_response", message, server: mode })
  })

  it("reports spawn failures", async () => {
    const error = await execute(Effect.scoped(Effect.flip(Effect.provide(
      McpClient.connect({ server: "missing", command: "flows-command-that-does-not-exist", args: [] }),
      NodeServices.layer
    ))))
    expect(error).toMatchObject({ code: "spawn_failed", server: "missing" })
  })

  it("fails a pending call when the server exits", async () => {
    const error = await execute(Effect.scoped(Effect.gen(function*() {
      const client = yield* connectNode("exit-mid-call")
      return yield* Effect.flip(client.callTool("add", { a: 1, b: 2 }).pipe(Effect.timeout("2 seconds")))
    })))
    expect(error).toMatchObject({ code: "connection_closed", server: "exit-mid-call" })
  })

  it("fails a pending call when the server closes stdin", async () => {
    const errors = await execute(Effect.scoped(Effect.gen(function*() {
      const client = yield* McpClient.connect({
        server: "close-stdin",
        command: process.platform === "win32" ? "python.exe" : "python3",
        args: ["-I", "-S", "-c", CLOSE_INPUT]
      }).pipe(Effect.provide(NodeServices.layer))
      const call = Effect.flip(client.callTool("add", { a: 1, b: 2 }).pipe(Effect.timeout("2 seconds")))
      return [yield* call, yield* call]
    })))
    for (const error of errors) {
      expect(error).toMatchObject({
        code: "connection_closed",
        server: "close-stdin",
        message: "MCP server \"close-stdin\" stdin closed"
      })
    }
  })

  it("allows callers to bound an unresponsive request", async () => {
    const error = await execute(Effect.scoped(Effect.gen(function*() {
      const client = yield* connectNode("hang")
      return yield* Effect.flip(client.callTool("add", {}).pipe(Effect.timeout("100 millis")))
    })))
    expect(error._tag).toBe("TimeoutError")
  })

  it("tears the child process down when its scope closes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flows-mcp-scope-"))
    const marker = join(directory, "closed")
    try {
      const pid = await execute(Effect.scoped(Effect.gen(function*() {
        yield* connectNode("normal", [marker])
        const child = Number(readFileSync(marker + ".pid", "utf8"))
        expect(child).toBeGreaterThan(0)
        expect(process.kill(child, 0)).toBe(true)
        return child
      })))
      // A zero signal probes liveness without terminating the child. Windows
      // terminates it directly, so only POSIX can also check the signal handler.
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })), {
        timeout: 2_000
      })
      if (process.platform !== "win32") expect(existsSync(marker)).toBe(true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("connects and projects tools through McpFlows.connected", async () => {
    const source = await execute(Effect.scoped(Effect.provide(
      McpFlows.connected({
        server: "connected",
        command: process.execPath,
        args: ["-e", SERVER, "normal"]
      }),
      NodeServices.layer
    )))
    const bindings = await execute(source.bindings())
    expect(bindings.map((binding) => binding.descriptor.name)).toEqual([
      "mcp/connected/add",
      "mcp/connected/error"
    ])
  })
})
