import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { changedFiles, computeAffected, declarationInputs } from "./Affected"

test("affected matches declared inputs and propagates through reverse dependencies", () => {
  const result = computeAffected({
    repoId: "repo", base: "abc", changedFiles: ["src/App.tsx", "README.md"],
    nodes: [
      { label: "//src:srcs", package: "//src", name: "srcs", rule: "Filegroup", kinds: [], private: false },
      { label: "//src:test", package: "//src", name: "test", rule: "Shell.Test", kinds: ["test"], private: false },
      { label: "//:docs", package: "//", name: "docs", rule: "Docs", kinds: ["docs"], private: false, plan: { inputs: ["README.md"] } }
    ],
    edges: [{ from: "//src:test", to: "//src:srcs", kind: "data" }],
    declarations: new Map([["//src:srcs", [{ pattern: "src/**", source: "declaration" as const }]]])
  })
  expect(result.affected).toEqual([
    { label: "//:docs", reason: "declared input: README.md" },
    { label: "//src:srcs", reason: "declared input: src/App.tsx" },
    { label: "//src:test", reason: "transitive via //src:srcs" }
  ])
  expect(result.signal).toContain("reverse graph")
})

test("a `**/` glob segment matches zero or more directories", () => {
  const result = computeAffected({
    repoId: "repo", base: "abc", changedFiles: ["src/App.ts", "src/a/b.ts", "src/App.css"],
    nodes: [{ label: "//:lib", package: "//", name: "lib", rule: "Filegroup", kinds: [], private: false }],
    edges: [],
    declarations: new Map([["//:lib", [{ pattern: "src/**/*.ts", source: "declaration" as const }]]])
  })
  expect(result.affected).toEqual([{ label: "//:lib", reason: "declared input: src/App.ts, src/a/b.ts" }])
})

test("exported declarations own their inputs and declaration file", async () => {
  const repo = await mkdtemp(join(tmpdir(), "smithers-affected-"))
  try {
    await writeFile(
      join(repo, "PACKAGE.ts"),
      `const app = S.Filegroup({ srcs: S.glob(["app/**"]) })\nexport const lib = S.Filegroup({ srcs: S.glob(["src/**"]) })\n`
    )
    const inputs = await declarationInputs(repo, ["PACKAGE.ts"])
    expect(inputs.get("//:app")?.map((input) => input.pattern)).toEqual(["app/**", "PACKAGE.ts"])
    expect(inputs.get("//:lib")?.map((input) => input.pattern)).toEqual(["src/**", "PACKAGE.ts"])
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test("changed files keep exact paths and both sides of a rename", async () => {
  const repo = await mkdtemp(join(tmpdir(), "smithers-affected-"))
  const git = (...args: Array<string>): void => {
    const run = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args])
    if (run.exitCode !== 0) throw new Error(run.stderr.toString())
  }
  try {
    git("init")
    await mkdir(join(repo, "old"))
    await mkdir(join(repo, "new"))
    await writeFile(join(repo, "a.ts"), "export const a = 1\n")
    await writeFile(join(repo, "old", "x.ts"), "export const x = 1\n")
    git("add", ".")
    git("commit", "-m", "baseline")
    await writeFile(join(repo, "a.ts"), "export const a = 1000\n")
    git("mv", "old/x.ts", "new/x.ts")
    await writeFile(join(repo, "my file.ts"), "export const mine = 1\n")
    const { files } = await changedFiles(repo)
    expect(files.sort()).toEqual(["a.ts", "my file.ts", "new/x.ts", "old/x.ts"])
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
