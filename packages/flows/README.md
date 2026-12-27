# @smthrs/flows

Import the durable workflow SDK from one package. Infrastructure services
use namespaces such as `Engine` and `Journal`. Authoring tools such as
`Flow` and `Action` are available directly.

## Check the workspace API

Use Node.js 22.19 or later with pnpm 11.21.0. From the repository root,
install the workspace and run the [export tests](test/index.test.ts).

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir packages/flows exec vitest run test/index.test.ts --coverage.enabled=false
```

The tests compare the barrel with the workspace package groups and the
exports of `@smthrs/flow`. If a namespace is missing, check the package's
`smthrs.group` and [barrel exports](src/index.ts) together.

```ts
import { namespaces } from "@smthrs/flows"

console.log(namespaces.includes("Journal")) // true
```

## Public API

| Export                                                                                                                                                        | Source                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `Artifacts`                                                                                                                                                   | `@smthrs/artifacts`               |
| `Canonical`                                                                                                                                                   | `@smthrs/canonical`               |
| `Capability`                                                                                                                                                  | `@smthrs/capability`              |
| `Crypto`                                                                                                                                                      | `@smthrs/crypto`                  |
| `Database`                                                                                                                                                    | `@smthrs/database`                |
| `Engine`                                                                                                                                                      | `@smthrs/engine`                  |
| `EngineStore`                                                                                                                                                 | `@smthrs/engine-store`            |
| `Jj`                                                                                                                                                          | `@smthrs/jj`                      |
| `Journal`                                                                                                                                                     | `@smthrs/journal`                 |
| `Kernel`                                                                                                                                                      | `@smthrs/kernel`                  |
| `Keys`                                                                                                                                                        | `@smthrs/keys`                    |
| `Observability`                                                                                                                                               | `@smthrs/observability`           |
| `Plan`                                                                                                                                                        | `@smthrs/plan`                    |
| `RunStore`                                                                                                                                                    | `@smthrs/run-store`               |
| `Sandbox`                                                                                                                                                     | `@smthrs/sandbox`                 |
| `StepCache`                                                                                                                                                   | `@smthrs/step-cache`              |
| `Sync`                                                                                                                                                        | `@smthrs/sync`                    |
| `Action`, `DurableClock`, `DurableDeferred`, `DurableQueue`, `Flow`, `FlowRuntime`, `Graph`, `Interpreter`, `RetryPolicy`, `Sleep`, `StepIdentity`, `WaitFor` | `@smthrs/flow`                    |
| `TimeTravel`                                                                                                                                                  | `@smthrs/time-travel` service key |

Namespacing preserves APIs such as `Kernel.ChildProcessSpawner.layerNoop` and
`RunStore.RunStore.layer`. Depend on an individual package when a narrower
dependency surface is preferable.

The `@smthrs/platform-*` bundles are deliberately absent, for the same reason
`effect`'s index does not re-export `@effect/platform-node`: a platform bundle
is chosen by the program that runs, not by the library it depends on.

## CommonJS and TypeScript

The published package points both module formats to ESM declarations.
In a CommonJS file checked with TypeScript's `node16` module mode, use
`await import("@smthrs/flows")` inside an async function to avoid TS1479.
The same applies to the runtime subpaths.

## Choose a runtime

Each runtime lives at its own import path. Both take an `owner.hostId`, an
`isAlive` check for previous owners, and layers for `StepBoundary`,
`WorkspaceSandbox` and flow registration.

- [`@smthrs/flows/NodeRuntime`](src/NodeRuntime.ts) opens `node:sqlite` at
  `filename`. Supply `Jj` and Effect's `FileSystem` and `Crypto`. The runtime
  provides a workspace and a local artifact store beside the database.
- [`@smthrs/flows/CloudflareRuntime`](src/CloudflareRuntime.ts) uses one
  SQLite-backed Durable Object's `ctx.storage` as `storage`. Supply `Jj`
  and Effect's `Crypto`. Provide `Workspace` and `ArtifactStore` if your
  flows need them.

## The barrel is a browser entry point

Run `pnpm run browser` at the workspace root to check that the barrel and
its browser dependencies bundle. A browser application running the durable
engine needs its own SQL client behind the `DurableWriter` contract.

Platform implementations are never re-exported through the namespaces here
either. Import `@smthrs/platform-node`, `@smthrs/platform-bun`,
`@smthrs/kernel/test/TestHost`, `@smthrs/database/node/NodeDatabase`, or
`@smthrs/journal/test/TestJournal` directly. See [browser support](../../docs/architecture/browser-support.md).

See the [documentation index](../../docs/pages/index.mdx) and
[flows reference](../../docs/pages/api/flows.md).
