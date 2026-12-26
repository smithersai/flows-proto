# @smthrs/chain

The Agent Chain spine: an append-only journal of typed events, keyed
replayable calls, and the trampoline that runs model-authored flow scripts.

## Run one link offline

Use Node.js 22.19 or later and install workspace dependencies with `pnpm install --frozen-lockfile` from the repository root. Save this example as `packages/chain/example.mts` and run `node packages/chain/example.mts` from the root.

````ts
import { Author, Catalog, Chain, Journal, ScriptRunner } from "@smthrs/chain"
import { Effect, Layer } from "effect"

const reply = ["```flow", "return done('ready')", "```"].join("\n")
const services = Layer.mergeAll(
  Journal.layerMemory(),
  Catalog.layer([]),
  Author.layerMock([reply]),
  ScriptRunner.layerInProcess
)

const result = await Effect.runPromise(
  Chain.run({ goal: "Confirm readiness" }).pipe(Effect.provide(services))
)
console.log(result)
````

The result is `{ _tag: "Done", value: "ready" }`. The mock supplies one fenced flow block, so this run needs no provider or external tools. Use the in-process runner only for trusted scripts. The [runner tests](test/RunnerConformance.test.ts) compare it with the QuickJS implementation.

## Replay and resume

`Journal.layerMemory(initial)` snapshots the initial event array when the layer is created. To resume, pass the events from a previous `journal.read` to a new layer. A completed chain returns its recorded outcome without another author call. Appending with a stale expected position fails with `journal_conflict`.

The [chain tests](test/Chain.test.ts) walk through replay, handoff and failure cases. Run `pnpm --dir packages/chain exec vitest run` from the repository root to exercise the package.
