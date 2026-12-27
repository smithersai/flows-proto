# @smthrs/platform-bun

The Bun Host bundle for `flows`.

The host combines a filesystem, paths, child processes, an HTTP client and
the Bun adapter from `@smthrs/jj`. The root module loads the required
`@effect/platform-bun` peer even under Node. Install it with the host.

```sh
npm install @smthrs/platform-bun @effect/platform-bun@4.0.0-rc.108 effect@4.0.0-rc.108
```

To try it without changing files, read the size of the package manifest
from the package directory.

```ts
import { BunHost } from "@smthrs/platform-bun"
import { Effect, FileSystem } from "effect"

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const contents = yield* fs.readFile("package.json")
  return contents.byteLength
})

console.log(await Effect.runPromise(Effect.provide(program, BunHost.layer)))
```

Expect a positive byte count. The [host tests](test/index.test.ts) also
check the filesystem extension used by the kernel. Run them from this
directory with `pnpm exec vitest run test/index.test.ts`.

Run commands through Effect’s `ChildProcess` and `ChildProcessSpawner`.
The Bun spawner uses the Node implementation. The host also runs under
Node in the package tests.

For outbound requests the host provides Effect’s `HttpClient` through
`BunHttpClient.layer` with `redirect: "manual"`. The caller receives each
redirect response and decides whether to follow it.

## Modules

- [`BunHost.layer`](src/BunHost.ts) supplies all five host services. The module
  also exports `BunChildProcessSpawner`, `BunFileSystem` and `BunHttpClient`.
- [`BunFileSystem.layer`](src/BunFileSystem.ts) uses the same
  `AtomicFileSystem.layer` as `@smthrs/platform-node`. Provide it on its own
  when a program needs only the filesystem.

The host resolves Node built-ins. The [browser check](../../scripts/browser-check.mjs)
keeps it out of browser bundles.
