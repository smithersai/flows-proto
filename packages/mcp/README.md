# @smthrs/mcp

Model Context Protocol client and flow adapter for `flows`.

Connect a local stdio server, fetch its tool catalog once and expose each
tool as a flow. The package root exports `McpClient`, `McpFlows` and
`McpError` as namespaces. The matching subpaths are also available.

## Try the local server

After installing the workspace dependencies, run the following command from
the repository root. The [integration test](test/RealServer.integration.test.ts)
uses Node.js child processes and real stdio. The broken pipe test also
requires Python 3 on PATH (`python.exe` on Windows or `python3` elsewhere).
It runs in isolated mode with only the standard library. This lets the
fixture close its input pipe on Windows while keeping its output open.
Python is only used by the test.

```sh
pnpm --dir packages/mcp exec vitest run test/RealServer.integration.test.ts --coverage.enabled=false
```

The connected fixture lists `mcp/connected/add` and `mcp/connected/error`.
If you receive `invalid_response` while connecting, check the entire
`tools/list` response. Every entry must have a nonempty string name. A null
entry fails the catalog even when an earlier entry is valid.

## List flows from your server

Pass an executable and its arguments to this function. Keep any calls to
the resulting bindings inside the scope that owns the connection. This
example returns only the names, which remain usable after the server exits.

```ts
import { NodeServices } from "@effect/platform-node"
import { McpFlows } from "@smthrs/mcp"
import { Effect } from "effect"

export const listNames = (command: string, args: string[]) =>
  Effect.scoped(Effect.gen(function*() {
    const source = yield* McpFlows.connected({ server: "local", command, args })
    const bindings = yield* source.bindings()
    return bindings.map((binding) => binding.descriptor.name)
  })).pipe(Effect.provide(NodeServices.layer))
```

`McpFlows.connected` needs `ChildProcessSpawner` and a `Scope` in its
requirements — the same services a host already provides for
`StandardFlows.shell`. The connection's lifetime is the scope's lifetime;
closing it tears down the spawned server. If either pipe closes, pending
and later tool calls fail with `connection_closed`. Reconnect to open a new
session before making further calls.

Each tool becomes a flow named `mcp/<server>/<tool>`, with the server's own
JSON Schema disclosed as the flow's input document. Capabilities and effects
are declared conservatively (`["*"]`, `tier: "irreversible"`) because an MCP
tool is opaque code this adapter does not control — the same "unprojectable
authority" fallback `@smthrs/registry/MarkdownFlow` uses for a skill with no
declared `capabilities`.

## Scope

- stdio transport only. HTTP/SSE transports are a different `Transport`
  implementation behind the same `internal/StdioTransport.Transport`-shaped
  interface, added when a server that needs one shows up.
- The tool catalog is fetched once, at connect time. A server that changes
  its tools later (`notifications/tools/list_changed`) is not re-polled;
  reconnect to refresh, the same shape `ctx.<domain>.reload()` gives every
  other transform source in this repo.
- Resources, prompts, sampling, and roots are not implemented. Add them to
  `McpClient` when a flow adapter needs them.
