import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const packageRoot = resolve(import.meta.dirname, "..")

/** The package a bare specifier resolves to, keeping the scope on scoped names. */
const packageOf = (specifier: string): string =>
  specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")

describe("README", () => {
  it("installs every package its examples import, at the manifest's versions", async () => {
    // Strict package layouts do not expose transitive or dev dependencies to
    // a consumer's own imports, so the install command must name each one.
    const readme = await readFile(resolve(packageRoot, "README.md"), "utf8")
    const manifest = JSON.parse(await readFile(resolve(packageRoot, "package.json"), "utf8")) as {
      readonly name: string
      readonly dependencies: Record<string, string>
      readonly devDependencies: Record<string, string>
    }
    const versions = { ...manifest.devDependencies, ...manifest.dependencies }

    const installed = [...readme.matchAll(/^pnpm add (.+)$/gm)]
      .flatMap((match) => (match[1] ?? "").split(" "))
    const imported = new Set(
      [...readme.matchAll(/^```ts\r?\n([\s\S]*?)^```$/gm)]
        .flatMap((block) => [...(block[1] ?? "").matchAll(/ from "([^"]+)"/g)])
        .map((match) => packageOf(match[1] ?? ""))
    )
    const expected = [...imported].map((name) => name === manifest.name ? name : `${name}@${versions[name]}`)

    expect(installed.sort()).toEqual(expected.sort())
  })
})
