import { NodeServices } from "@effect/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ChildProcess from "effect/unstable/process/ChildProcess"
import * as Spawner from "effect/unstable/process/ChildProcessSpawner"
import * as Fs from "node:fs/promises"

export const writeFixture = (path: string, body: string): Promise<void> => Fs.writeFile(path, body, "utf8")

// Windows cannot spawn a JavaScript file by its shebang. Give only this
// fixture an interpreter. Keep the OS process, arguments, environment,
// working directory, stdio and cancellation behavior of the real spawner.
export const fixtureServices = (path: string) =>
  Layer.effect(
    Spawner.ChildProcessSpawner,
    Effect.map(Spawner.ChildProcessSpawner, (host) =>
      Spawner.make((command) =>
        host.spawn(
          command._tag === "StandardCommand" && command.command === path
            ? ChildProcess.make(process.execPath, [path, ...command.args], command.options)
            : command
        )
      ))
  ).pipe(Layer.provideMerge(NodeServices.layer))
