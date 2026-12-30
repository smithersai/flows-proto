# smthrs CLI

`smthrs` uses incur and the Bazel verb model. A verb selects a target set.
Targets do not contain per-command scripts.

```sh
smthrs install --workspace /Users/williamcory/flows/flows
smthrs build //packages/...
smthrs test //packages/flow:test
smthrs lint //packages/flow:lint
smthrs query 'deps(//packages/flow:lib)'
smthrs graph //packages/... --mermaid
```

`install` executes the `smthrs` package's Install Flow with the pnpm layer.
`build`, `test`, `lint`, `query`, and `graph` evaluate and print plans only.

## Build stamps

The executor expands stamp tokens in command arguments just before launch.
It inserts each value literally. Dollar signs and text that looks like a
second stamp inside a value pass through unchanged.

## Agent verdicts

A cached verdict covers the rendered prompt, including file contents and
the candidate write-set. A change to those inputs starts a new session.
Overlapping diff declarations include each distinct base. The file list
still includes each path once.

Set `SMTHRS_AGENT_TIMEOUT_MS` to an integer from 1 to 2147483647 to
override the default session timeout in milliseconds.

## Cache directory

Every command takes `--cache-dir`, a workspace-relative directory holding the
result cache and rule scratch files. Precedence is the flag, then the `Workspace`
declaration exported from the root `BUILD.ts` file, then `.flows`. An empty
value, an absolute path, and any `..` segment fail the command.

When the declaration sets `gitignored: true`, the command first ensures the
root `.gitignore` carries an entry for the directory, creating the file when it
is absent and leaving it alone when an equivalent entry is already there.
Within a single CLI process, updates for the same resolved workspace run in
sequence. Each update reads the file again, so concurrent requests for
different cache directories preserve each other's entries. Separate
processes can still overwrite one another's edits.

If opening an existing `.gitignore` fails, the command reports the read
error and preserves the file. A denied read of `BUILD.ts` also stops the
command. Check read access for the account running the build before
retrying. A missing declaration can use defaults. An unreadable one cannot.

Discovery never lists a path inside the directory, so its content cannot feed
input discovery or a digest, and the directory name itself never enters a cache
key.

## BUILD.ts runtime

The source package requires Node 22.19 or newer. Its JavaScript bin bootstrap
uses the programmatic `tsx` loader that ships as a CLI dependency, then loads
the TypeScript command modules and BUILD.ts files. A built JavaScript
distribution can remove the command-module loader, but BUILD.ts evaluation
still requires tsx or equivalent runtime TypeScript support. BUILD.ts files
must use erasable TypeScript syntax and top-level imports.

Discovery asks git for tracked and non-ignored files, skips `node_modules` and
the resolved cache directory, and falls back to a root `.gitignore` walker
outside a git worktree that skips the same paths. Exact labels
load one BUILD.ts module. Recursive patterns load BUILD.ts modules in the
selected subtree. Direct imports evaluate dependency BUILD.ts modules through
the normal ESM module graph.

## Remote cache

The root `BUILD.ts` may export `RemoteCache.make({ endpoint, tokenEnv })`.
Endpoints must use HTTPS and `tokenEnv` defaults to `SMITHERS_CACHE_TOKEN`.
`SMITHERS_CACHE_URL` overrides the declared endpoint. Token values are read only
from the named environment variable and are removed before target tools spawn.

The CLI reads through HTTP `/ac`. Local hits avoid the network and remote
hits populate the local cache. Publications above 1 MiB stay local. The next
eligible entry still uses the remote. A remote failure warns once and disables
the remote for the rest of the process. A `409` conflict produces a warning
and the run continues.
