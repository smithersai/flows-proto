# @smthrs/step-cache

The flows step result cache: which sealed action results may be reused.
Split out of `@smthrs/journal` — see
[how the journal and stores divide responsibility](../../docs/concepts/journal.md).

`CacheStore` is a keyed memoization of sealed step results, addressed by the
step key digest of [Step Keys](../../docs/concepts/step-keys.md). It is
deliberately called a _cache_: entries may be evicted, a stale entry is a miss
rather than a corruption, and admission is gated the same way for normal
execution, replay, and speculation validation alike.

It shares nothing with the journal or the run store beyond the database
underneath. It uses `@smthrs/database` for storage and `@smthrs/canonical` for
result encoding.

```sh
pnpm add @smthrs/step-cache
```

## Public API

The root exports these namespaces, also available from matching
`@smthrs/step-cache/*` subpaths.

| Namespace            | Public exports                                                                                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CacheStore`         | `CacheEntry`, `GetOptions`, `EvictOptions`, `PutResult`, `CacheStoreErrorCode`, `CacheStoreError`, `Service`, `CacheStore`, `make`, `makeNoop`, `layerNoop`, and SQL `layer`. |
| `CacheStoreMetrics`  | Lookup counters `lookups`, `hit`, `miss` and recording counters `puts`, `put`.                                                                                                |
| `CombinedCacheStore` | `Options`, `make` and `layer` for local-first lookups and remote publication.                                                                                                 |
| `Migrations`         | `set` (the head and recorded ledger), `run` and prerequisite `layer`.                                                                                                         |
| `RemoteCacheStore`   | `Options`, `make` and `layer` for HTTP-backed entries.                                                                                                                        |

The SQL store exposes `get`, `put` and `evict`. With `recordedBy`, `get` checks
the recorded event first and falls back to the current head. A combined store
consults the remote tier only after a local miss. An exact remote replay hit
goes through the local store's optional `record` operation, which keeps it in
the ledger without changing the head. Stores without `record` skip this write.
A remote fallback can populate the head.

The root is written against the driver-neutral `@smthrs/database` contract and
bundles for the browser. The test double binds a Node SQLite database, so it
lives under an explicit subpath:

| Import                                   | Public exports                                                |
| ---------------------------------------- | ------------------------------------------------------------- |
| `@smthrs/step-cache/test/TestCacheStore` | **Node only.** `layer`, providing a migrated in-memory cache. |

An engine needs this package, `@smthrs/journal`, and `@smthrs/run-store` over
one database; `@smthrs/engine-store/Migrations` composes all four migration
sets, and `@smthrs/engine-store/test/TestStores` is the in-memory bundle.

```ts
import { DurableWriter } from "@smthrs/database"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { CacheStore, Migrations } from "@smthrs/step-cache"
import { Effect, Layer } from "effect"

const database = Layer.provideMerge(
  DurableWriter.layer(),
  NodeDatabase.layer({ filename: "flows.db" })
)
const cache = CacheStore.layer.pipe(
  Layer.provide(Layer.provideMerge(Migrations.layer, database))
)

const program = Effect.gen(function*() {
  const store = yield* CacheStore.CacheStore
  return yield* store.get("digest")
}).pipe(Effect.provide(cache))
```

See the [step keys concept](../../docs/concepts/step-keys.md).
