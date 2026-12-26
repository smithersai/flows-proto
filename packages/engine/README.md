# @smthrs/engine

The runtime that executes `@smthrs/flow` flows, plus the transport
projections that expose them. It implements `FlowRuntime` — the port
`@smthrs/flow` declares — over a low-level encoded contract, and ships a
volatile in-memory implementation of it; `@smthrs/engine-store` supplies
durable persistence over the same seam.

Use the packages from this checkout together. The examples below run in
the engine workspace after installing dependencies at the repository root.
The transport example also imports `@smthrs/plan` to build a flow body.

## Mental model

A `Flow` is the durable program and `Action` values are its recorded
operations — both defined in `@smthrs/flow`. This package is what runs them.

```text
@smthrs/flow                    @smthrs/engine
  Flow, Action,   ── port ──▶   FlowEngine
  DurableDeferred,  FlowRuntime   records, suspends, resumes
  DurableClock,                        │
  DurableQueue,                        ▼
  RetryPolicy                    Encoded seam
                                 (in-memory here,
                                  durable in engine-store)
```

| Source               | Role                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FlowEngine/`        | Interprets flows, executes actions, stores outcomes, and resumes suspended executions. `Encoded.ts` is the low-level seam, `make.ts` adapts it to the typed port, `layerMemory.ts` is the in-memory implementation, `FlowInstance.ts` builds per-execution state, and `SnapshotBoundary.ts` is the compensable host hook. |
| `FlowProxy.ts`       | Derives HTTP and RPC definitions for remotely invoking flows.                                                                                                                                                                                                                                                             |
| `FlowProxyServer.ts` | Connects those definitions to the actual flows and engine.                                                                                                                                                                                                                                                                |
| `index.ts`           | Exposes the public namespaces.                                                                                                                                                                                                                                                                                            |

## Public API

The root exports these namespaces, also available from matching
`@smthrs/engine/*` subpaths. The flow-authoring namespaces live in
[`@smthrs/flow`](../flow/README.md).

| Namespace         | Public exports                                                                                                                                                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FlowEngine`      | Implementation boundary `Encoded` and `ActionExecuteOptions`; `makeUnsafe`, which adapts an `Encoded` implementation into `@smthrs/flow`'s `FlowRuntime`; in-memory `layerMemory`; per-run state constructor `makeInstance`; compensable-step `SnapshotBoundaryOptions` and `SnapshotBoundary`. |
| `FlowProxy`       | `toRpcGroup` / `ConvertRpcs` and `toHttpApiGroup` / `ConvertHttpApi` derive execute, discard, and resume transports from flows.                                                                                                                                                                 |
| `FlowProxyServer` | `layerRpcHandlers`, `layerHttpApi`, and `RpcHandlers` implement the derived transports.                                                                                                                                                                                                         |

## Get the in-memory runtime

`FlowEngine.layerMemory` supplies the service declared by
`@smthrs/flow`. Read the `FlowRuntime.FlowRuntime` tag inside the effect.

```ts
import { FlowEngine } from "@smthrs/engine"
import { FlowRuntime } from "@smthrs/flow"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const runtime = yield* FlowRuntime.FlowRuntime
  return typeof runtime.execute
}).pipe(Effect.provide(FlowEngine.layerMemory))

console.log(await Effect.runPromise(program)) // function
```

## Derive HTTP and RPC handlers

This example defines a flow that returns a constant decision. Use the same
flow list and prefix for the RPC group and its handlers.

```ts
import { FlowProxy, FlowProxyServer } from "@smthrs/engine"
import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"
import { HttpApi } from "effect/unstable/httpapi"

const Review = Flow.make("Review", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
  body: () => Node.succeed("accepted")
})
const flows = [Review] as const
const options = { prefix: "flows_" } as const
const ReviewRpcs = FlowProxy.toRpcGroup(flows, options)
const ReviewApi = HttpApi.make("api").add(FlowProxy.toHttpApiGroup("flows", flows))
const RpcHandlers = FlowProxyServer.layerRpcHandlers(flows, options)
const HttpHandlers = FlowProxyServer.layerHttpApi(ReviewApi, "flows", flows)

console.log([...ReviewRpcs.requests.keys()])
```

Expect `flows_Review`, `flows_ReviewDiscard` and `flows_ReviewResume`.
Creating the handler layers does not start a server. See the
[server tests](test/FlowProxyServer.test.ts) for how to supply an interpreter,
the engine and any action implementations. The [proxy tests](test/FlowProxy.test.ts)
show how a caller passes an execution ID with a payload.

Both server layers require `Flow.Requirements` for each flow and the schema
services in `Flow.RequirementsHandler`. TypeScript catches a missing
`Action.toLayer` on the server. A client only encodes a payload and decodes
a result.
