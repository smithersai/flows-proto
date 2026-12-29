import * as Fs from "node:fs/promises"

/** A direct-spawn fixture for --version probes. Windows needs a real executable
 * and creating symlinks there can require extra privileges. */
export const installVersionProbe = async (path: string): Promise<void> => {
  if (process.platform === "win32") await Fs.copyFile(process.execPath, path)
  else await Fs.symlink(process.execPath, path)
}
