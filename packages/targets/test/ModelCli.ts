import * as Fs from "node:fs/promises"
import { onTestFinished, vi } from "vitest"

const fixtures = new Set<string>()

export const writeModelCli = async (path: string, body: string): Promise<string> => {
  await Fs.writeFile(path, body, "utf8")
  fixtures.add(path)
  onTestFinished(() => {
    fixtures.delete(path)
  })
  return path
}

// Windows cannot execute a script by its shebang. Give only registered
// fixtures an interpreter. Git, missing executables, pipes, process groups
// and cancellation still go through the real OS spawn.
export const fixtureProcesses = async () => {
  const child = await vi.importActual<typeof import("node:child_process")>("node:child_process")
  return {
    ...child,
    spawn: (...args: Parameters<typeof child.spawn>) => {
      const [file, argv, options] = args
      return fixtures.has(file)
        ? child.spawn(process.execPath, [file, ...argv], options)
        : child.spawn(...args)
    }
  }
}
