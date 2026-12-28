import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/* A subprocess, so the empty PATH never leaks into the other suites. */
test("a missing Git answers inspection-failed instead of rejecting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-no-git-"))
  try {
    const script = `
      const { inspectLocalRepository } = await import(${JSON.stringify(join(import.meta.dir, "LocalRepository.ts"))})
      console.log(JSON.stringify(await inspectLocalRepository(${JSON.stringify(directory)}, "read")))
    `
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, PATH: directory },
      stdout: "pipe",
      stderr: "inherit"
    })
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ status: "error", code: "inspection-failed" })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
