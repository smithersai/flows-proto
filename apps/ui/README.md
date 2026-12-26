# Smithers desktop app

`smithers-ui` is the private Electrobun app in this workspace. Vite builds the
React renderer into `dist/`. The Bun process starts a local HTTP server and
opens the window at that server's origin on `127.0.0.1`. The port is chosen
automatically unless you set `SMITHERS_LOCAL_PORT`.

## Start the app

Use Node.js 22.19 or later, the workspace's pnpm version and Bun. Run these
commands from the repository root in a shell that supports inline environment
variables.

```sh
pnpm install
SMITHERS_LOCAL_MODE=offline pnpm --filter smithers-ui run start
```

`start` prepares the Electrobun devkit, builds the renderer and opens the
desktop window. Offline mode disables Smithers Cloud requests at runtime.
Omit the environment variable for the native launcher's default hybrid mode.
See the [runtime contract](docs/LOCAL-APP.md) for the available hosts.

The first devkit setup downloads Hutch and Electrobun. If installation warns
that setup was incomplete, run `pnpm --filter smithers-ui run devkit` with
network access before retrying. This prepares the files under `.hutch/devkit`
that Vite and TypeScript read.

## Work on a change

| From the repository root | What it does |
| --- | --- |
| `pnpm --filter smithers-ui run build:web` | Rebuild the renderer in `apps/ui/dist/`. |
| `pnpm --filter smithers-ui run dev` | Run `electrobun dev --watch` with an existing renderer build. |
| `pnpm --filter smithers-ui run build` | Run `build:native`, which runs `build:web` and then `electrobun build`. |
| `pnpm --filter smithers-ui run typecheck` | Prepare the devkit and check the app with TypeScript. |
| `pnpm --filter smithers-ui run test` | Run the Bun tests under `src/`. |

The watch command skips Vite and ignores `dist/**`. After editing
[`src/mainview/`](src/mainview/), restart with `start` to see a fresh build.
Window setup lives in [the native entry point](src/bun/index.ts) and local
request handling in [the Bun server](src/bun/server.ts). Shared wire contracts
live in [`apps/shared`](../shared/).

For a focused check of the composer, run this without opening a native window.

```sh
pnpm --filter smithers-ui exec bun test ./src/mainview/state/ComposerHotPath.test.tsx
```

The slash-menu test presses ArrowDown and checks that the next option scrolls
into view and is selected while the textarea keeps focus.
