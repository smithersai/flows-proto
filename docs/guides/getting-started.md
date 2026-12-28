# Getting started

Run a typed greeting flow in memory. Its execution history lasts for the life of the engine.

## Prerequisites

Use Node.js 22.19 or newer. Before installing with pnpm, merge these overrides
into `pnpm-workspace.yaml` so the shared adapter matches the Effect version.

```yaml
overrides:
  "@effect/platform-node@4.0.0-rc.108>@effect/platform-node-shared": "4.0.0-rc.108"
  "@effect/platform-bun@4.0.0-rc.108>@effect/platform-node-shared": "4.0.0-rc.108"
```

```sh
pnpm add @smthrs/flow @smthrs/engine effect@4.0.0-rc.108 @effect/platform-node@4.0.0-rc.108 --save-exact
```

## Define and run a flow

Save this program as `greeting.mts` and run `node greeting.mts`. It prints `Hello, Ada.`

```ts
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

const Greet = Action.make("examples/Greet", {
  payload: { name: Schema.String },
  success: Schema.String
})

const Greeting = Flow.make("examples/Greeting", {
  payload: { name: Schema.String },
  success: Schema.String,
  body: (payload) => Greet.call(payload)
})

const GreetingLayer = Layer.mergeAll(
  Greet.toLayer(({ name }) => Effect.succeed(`Hello, ${name}.`)),
  Interpreter.layer(Greeting)
).pipe(
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(NodeCrypto.layer)
)

const program = Greeting.execute(
  { name: "Ada" },
  { executionId: "greeting-ada-1" }
).pipe(Effect.provide(GreetingLayer))

Effect.runPromise(program).then(console.log)
```

`Greet.toLayer` supplies the action's implementation. The flow body plans the
action with `Greet.call`, and `Interpreter.layer` runs that plan. Even in
memory, the engine needs `NodeCrypto.layer` to identify each step.

## Choose an execution ID

An explicit `executionId` wins. Omit it and the engine uses the flow tag and
the flow's `idempotencyKey` if you declared one. Otherwise it asks
`Flow.CurrentExecutionIds`. By default, the same flow tag and canonical
payload produce the same ID. Use distinct explicit IDs for independent runs
with identical inputs.

Use an idempotency key when different inputs identify the same request.
Replace `greeting.mts` with this version and run it again. It prints `true`
because `Ada` and `ada` derive the same ID, then prints `Hello, Ada.`

```ts
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

const Greet = Action.make("examples/Greet", {
  payload: { name: Schema.String },
  success: Schema.String
})

const Greeting = Flow.make("examples/Greeting", {
  payload: { name: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ name }) => name.normalize("NFC").toLowerCase(),
  body: (payload) => Greet.call(payload)
})

const GreetingLayer = Layer.mergeAll(
  Greet.toLayer(({ name }) => Effect.succeed(`Hello, ${name}.`)),
  Interpreter.layer(Greeting)
).pipe(
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(NodeCrypto.layer)
)

const program = Effect.gen(function*() {
  const first = yield* Greeting.executionId({ name: "Ada" })
  const second = yield* Greeting.executionId({ name: "ada" })
  console.log(first === second)
  return yield* Greeting.execute({ name: "Ada" })
})

console.log(await Effect.runPromise(program.pipe(Effect.provide(GreetingLayer))))
```

The key normalizes the name for identification only. The action receives the
original spelling.

## Choose the next guide

- Add durable boundaries in [Writing a flow](writing-a-flow.md).
- Replace memory state with the SQL-backed composition in [Assembling a durable engine](durable-engine.md).
- Build deterministic fixtures in [Testing](testing.md).

The [Durable execution model](../concepts/durable-execution-model.md) explains what changes when the durable engine is used.
