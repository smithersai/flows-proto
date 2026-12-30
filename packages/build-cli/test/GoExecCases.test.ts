import { Smithers as S } from "@smthrs/targets"
import { createHash } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import * as GoExec from "../src/GoExec.ts"
import * as StampExec from "../src/StampExec.ts"

interface Options {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
}
interface Call extends Options {
  readonly file: string
  readonly args: ReadonlyArray<string>
}
interface Reply {
  readonly error?: Error
  readonly stdout?: string
  readonly stderr?: string
}

const host = vi.hoisted(() => ({
  bins: new Map<string, string>(),
  calls: [] as Array<Call>,
  probes: [] as Array<unknown>,
  reply: (_call: Call): Reply => ({})
}))

// Every toolchain process is a stub, so no test depends on an installed Go or Nix.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execFile: (
    file: string,
    args: ReadonlyArray<string>,
    options: Options,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    const call = { ...options, file, args }
    host.calls.push(call)
    const reply = host.reply(call)
    callback(reply.error ?? null, reply.stdout ?? "", reply.stderr ?? "")
  }
}))
vi.mock("../src/PackageTree.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findOnPath: (name: string) => host.bins.get(name),
  probeVersion: async (path: string, options: object) => {
    host.probes.push({ path, ...options })
    return { exitCode: 0, output: "go version go1.26.0 stub/arch" }
  }
}))

const goPath = "/stub/go"
const libName = "example.test/lib"
const appName = "example.test/cmd/app"
const appFile = "services/cmd/app/main.go"
const libFiles = [
  "lib/cgo.go",
  "lib/external_test.go",
  "lib/lib.go",
  "lib/lib_test.go",
  "lib/schema.json",
  "lib/testdata/in.txt",
  "lib/testdata/out.txt"
]
const nix = S.Nix.DevShell({ flake: S.file("//flake.nix"), lock: S.file("//flake.lock") })
const go = S.Go.Toolchain({
  mod: S.file("//go.mod"),
  sum: S.file("//go.sum"),
  versions: nix,
  cgo: false,
  experiments: ["jsonv2", "synctest"]
})
const nestedGo = S.Go.Toolchain({ mod: S.file("//services/go.mod"), sum: S.file("//services/go.sum"), versions: nix })
const libPackages = S.Go.Packages({ pkgs: ["//lib/..."] })
const fetchModules = S.Go.ModDownload({
  mod: S.file("//go.mod"),
  sum: S.file("//go.sum"),
  outDirs: ["//.gomodcache"],
  sandbox: { network: true }
})
const toolchainEnv = { CGO_ENABLED: "0", GOEXPERIMENT: "jsonv2,synctest" }

const closureOf = (packages: ReadonlyArray<string>, files: ReadonlyArray<string>) => ({
  packages,
  files: files.map((file) => [file, createHash("sha256").update(file).digest("hex")])
})

const goList = (root: string) => {
  const lib = {
    ImportPath: libName,
    Dir: NodePath.join(root, "lib"),
    Doc: "unbalanced } { and \"quoted\" \\",
    GoFiles: ["lib.go"],
    CgoFiles: ["cgo.go"],
    TestGoFiles: ["lib_test.go"],
    XTestGoFiles: ["external_test.go"],
    EmbedFiles: ["schema.json"],
    TestEmbedFiles: ["testdata/in.txt"],
    XTestEmbedFiles: ["testdata/out.txt"]
  }
  const app = { ImportPath: appName, Dir: NodePath.join(root, "services/cmd/app"), GoFiles: ["main.go"] }
  // Neither row can be read: one has no directory, the other is outside the workspace.
  const std = [{ ImportPath: "unsafe" }, {
    ImportPath: "fmt",
    Dir: NodePath.join(root, "../goroot"),
    GoFiles: ["fmt.go"]
  }]
  const direct = new Map<string, ReadonlyArray<object>>([
    ["./...", [lib, app, { Dir: root }]],
    ["./lib", [lib]],
    ["./lib/...", [lib]],
    ["./services/cmd/app", [app]],
    [libName, [lib]]
  ])
  const dependencies = new Map<string, ReadonlyArray<object>>([[libName, [...std, lib]], [appName, [...std, lib, app]]])
  return ({ args }: Call): Reply => {
    const source = args.includes("-deps") ? dependencies : direct
    const rows: Array<object> = []
    for (const pattern of args.slice(args.indexOf("-json") + 1)) {
      const found = source.get(pattern)
      if (found === undefined) return { error: new Error("exit status 1"), stderr: `no package matches ${pattern}` }
      rows.push(...found)
    }
    return { stdout: rows.map((row) => JSON.stringify(row, null, 2)).join("\n") }
  }
}

const temporaryDirectories: Array<string> = []
const fixture = async (packagePath = "", toolchains: ReadonlyArray<unknown> = [nix, go]): Promise<GoExec.Context> => {
  const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-go-cases-")))
  temporaryDirectories.push(root)
  const authorities = ["go.mod", "go.sum", "services/go.mod", "services/go.sum", "flake.nix", "flake.lock"]
  for (const file of [...authorities, ...libFiles, appFile]) {
    await Fs.mkdir(NodePath.dirname(NodePath.join(root, file)), { recursive: true })
    await Fs.writeFile(NodePath.join(root, file), file, "utf8")
  }
  host.reply = goList(root)
  return { root, packagePath, workspace: { toolchains } as unknown as GoExec.Context["workspace"] }
}

beforeEach(() => {
  host.bins.clear()
  host.calls.length = 0
  host.probes.length = 0
})
afterAll(async () =>
  Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
)

describe("Go and Nix host resolution", () => {
  it("probes from the declared module and keys on its authority files", async () => {
    const context = await fixture("", [nix, nestedGo])
    expect(await GoExec.resolveGo(context)).toEqual({
      ok: false,
      refusal: "host binary \"go\" is not present on PATH",
      identity: { tag: "GoBin", absent: true }
    })
    host.bins.set("go", goPath)
    const before = await GoExec.resolveGo(context)
    const paths = ["services/go.mod", "services/go.sum", "flake.nix", "flake.lock"]
    expect(before).toMatchObject({
      ok: true,
      path: goPath,
      identity: { cwd: "services", probe: { exitCode: 0 }, authorities: paths.map((path) => ({ path })) }
    })
    expect(host.probes).toEqual([{ path: goPath, cwd: NodePath.join(context.root, "services"), args: ["version"] }])
    await Fs.writeFile(NodePath.join(context.root, "services/go.sum"), "a changed dependency checksum", "utf8")
    expect((await GoExec.resolveGo(context)).identity).not.toEqual(before.identity)
  })

  it("uses the workspace root and an empty environment without a Go toolchain", async () => {
    const context = await fixture("", [])
    host.bins.set("go", goPath)
    expect(await GoExec.resolveGo(context)).toMatchObject({ ok: true, identity: { cwd: "", authorities: [] } })
    expect(GoExec.toolchainEnvironment(context)).toEqual({})
    expect(GoExec.toolchainEnvironment({ ...context, workspace: (await fixture()).workspace })).toEqual(toolchainEnv)
  })

  it("resolves a Nix tool through the dev shell and trims its path", async () => {
    const context = await fixture()
    host.bins.set("nix", "/stub/nix")
    host.reply = () => ({ stdout: "/nix/store/hurl/bin/hurl\n" })
    expect(await GoExec.resolveNix("hurl", context)).toMatchObject({
      ok: true,
      path: "/nix/store/hurl/bin/hurl",
      identity: { name: "hurl", nix: "/stub/nix", authority: [{ path: "flake.nix" }, { path: "flake.lock" }] }
    })
    expect(host.calls).toMatchObject([{ args: ["develop", "--command", "which", "hurl"], cwd: context.root }])
  })

  it.each<{ label: string; reply: Reply; diagnostic: string }>([
    {
      label: "stderr",
      reply: { error: new Error("exit 1"), stderr: "no hurl here" },
      diagnostic: "failed: no hurl here"
    },
    { label: "the process error", reply: { error: new Error("spawn EACCES") }, diagnostic: "failed: spawn EACCES" },
    { label: "an empty path", reply: { stdout: "\n" }, diagnostic: "which returned no path" }
  ])("refuses a Nix tool and reports $label", async ({ diagnostic, reply }) => {
    const context = await fixture()
    host.bins.set("nix", "/stub/nix")
    host.reply = () => reply
    const resolved = await GoExec.resolveNix("hurl", context)
    expect(resolved).toMatchObject({ ok: false, refusal: expect.stringContaining(diagnostic) })
    expect(resolved).toMatchObject({ refusal: expect.stringContaining("Nix dev shell does not provide \"hurl\"") })
  })

  it("records an absent Nix without inventing authority files", async () => {
    expect(await GoExec.resolveNix("hurl", await fixture("", []))).toEqual({
      ok: false,
      refusal: "host binary \"nix\" is not present on PATH (required by S.Nix.bin(\"hurl\"))",
      identity: { tag: "NixBin", name: "hurl", absent: true, authority: [] }
    })
  })
})

describe("Go rule planning", () => {
  it.each<{ label: string; pkgs: unknown }>([
    { label: "patterns", pkgs: ["//lib/..."] },
    { label: "a Go.Packages target", pkgs: libPackages },
    { label: "a target's files", pkgs: { _tag: "TargetFiles", target: libPackages } }
  ])("digests every workspace source selected by $label", async ({ pkgs }) => {
    const planned = await GoExec.planRule("Go.Packages", { pkgs }, await fixture("services"), goPath)
    expect(planned.closureIdentity).toEqual(closureOf([libName], libFiles))
    expect(planned.argv).toBeUndefined()
    expect(host.calls.map((call) => call.args)).toEqual([
      ["list", "-json", "./lib/..."],
      ["list", "-deps", "-json", libName]
    ])
  })

  it("subtracts packages and anchors only relative patterns", async () => {
    const context = await fixture("services")
    const pkgs = { _tag: "FilesDifference", left: ["//..."], right: libPackages }
    const difference = await GoExec.planRule("Go.Packages", { pkgs }, context, goPath)
    expect(difference.closureIdentity).toEqual(closureOf([appName], [...libFiles, appFile]))
    host.calls.length = 0
    const both = await GoExec.planRule("Go.Packages", { pkgs: [libName, "./cmd/app"] }, context, goPath)
    expect(host.calls[0]?.args).toEqual(["list", "-json", libName, "./services/cmd/app"])
    expect(both.closureIdentity).toEqual(closureOf([appName, libName], [...libFiles, appFile]))
  })

  it("rejects with the go list command and its stderr", async () => {
    await expect(GoExec.planRule("Go.Test", { pkgs: ["./missing"] }, await fixture(), goPath)).rejects.toThrow(
      "/stub/go list -json ./missing failed: no package matches ./missing"
    )
  })

  it("plans a stamped cross-compile and lists its graph for the same platform", async () => {
    const attrs = { pkg: "./cmd/app", out: "bin/app", cgo: true, goos: "linux", goarch: "arm64", env: { MODE: "ci" } }
    const flags = { ldflags: ["-s", "-w"], stamp: { "main.Version": S.Stamp.version } }
    const planned = await GoExec.planRule("Go.Binary", { ...attrs, ...flags }, await fixture("services"), goPath)
    const linker = `-s -w -X main.Version=${StampExec.token("main.Version", S.Stamp.version)}`
    const env = { ...toolchainEnv, CGO_ENABLED: "1", GOOS: "linux", GOARCH: "arm64", MODE: "ci" }
    expect(planned).toEqual({
      argv: [goPath, "build", "-o", "services/bin/app", "-ldflags", linker, "./services/cmd/app"],
      env,
      outDirs: ["services/bin"],
      writeSet: [],
      closureIdentity: closureOf([appName], [...libFiles, appFile])
    })
    expect(host.calls).toMatchObject([{ env }, { env }])
  })

  it("runs gotestsum offline against the declared module cache, but not while listing", async () => {
    const context = await fixture()
    const attrs = { pkgs: ["./lib"], runner: "gotestsum", timeout: "30s", offline: true, data: ["x", fetchModules] }
    const refused = await GoExec.planRule("Go.Test", attrs, context, goPath)
    expect(refused.refusal).toContain("host binary \"gotestsum\" is not present on PATH")
    expect(refused.argv).toBeUndefined()
    host.bins.set("gotestsum", "/stub/gotestsum")
    const planned = await GoExec.planRule("Go.Test", attrs, context, goPath)
    const offline = { ...toolchainEnv, GOPROXY: "off", GOFLAGS: "-mod=readonly" }
    expect(planned.argv).toEqual(["/stub/gotestsum", "--", "-timeout", "30s", libName])
    expect(planned.env).toEqual({ ...offline, GOMODCACHE: NodePath.join(context.root, ".gomodcache") })
    for (const call of host.calls) expect(call.env?.["GOPROXY"]).toBe(process.env["GOPROXY"])
    const uncached = await GoExec.planRule("Go.Test", { pkgs: ["./lib"], offline: true }, context, goPath)
    expect(uncached.env).toEqual(offline)
  })

  it("plans downloads, lint fixes and read-only lint without listing packages", async () => {
    const context = await fixture("services")
    const download = await GoExec.planRule("Go.ModDownload", { outDirs: [".cache/mod", "//shared"] }, context, goPath)
    expect(download).toMatchObject({ argv: [goPath, "mod", "download"], outDirs: ["services/.cache/mod", "shared"] })
    expect(download.env["GOMODCACHE"]).toBe(NodePath.join(context.root, "services/.cache/mod"))
    const attrs = { pkgs: ["./...", "//lib"], config: S.file("//.golangci.yml"), version: "v2.1.0" }
    const linter = "github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.1.0"
    const command = [goPath, "run", linter, "run", "--config", ".golangci.yml"]
    const check = await GoExec.planRule("Go.Lint", attrs, context, goPath)
    expect(check).toMatchObject({ argv: [...command, "./services/...", "./lib"], writeSet: [] })
    const fix = await GoExec.planRule("Go.Lint", { ...attrs, changes: ["main.go"] }, context, goPath)
    expect(fix.argv).toEqual([...command, "--fix", "./services/...", "./lib"])
    expect(fix.writeSet).toEqual(["services/main.go"])
    expect(host.calls).toEqual([])
  })

  it("plans generation writes and bounded fuzzing from a nested package", async () => {
    const context = await fixture("services")
    const attrs = { pkgs: ["//lib"], changes: ["gen.go", "//lib/generated.go"] }
    expect(await GoExec.planRule("Go.Generate", attrs, context, goPath)).toMatchObject({
      argv: [goPath, "generate", libName],
      writeSet: ["services/gen.go", "lib/generated.go"],
      closureIdentity: closureOf([libName], libFiles)
    })
    const fuzz = { pkg: "./cmd/app", fuzz: "FuzzMain", time: "10x" }
    const command = [goPath, "test", "./services/cmd/app", "-run=^$", "-fuzz=FuzzMain", "-fuzztime=10x"]
    expect((await GoExec.planRule("Go.Fuzz", fuzz, context, goPath)).argv).toEqual(command)
    const parallel = await GoExec.planRule("Go.Fuzz", { ...fuzz, parallel: 3 }, context, goPath)
    expect(parallel.argv).toEqual([...command, "-parallel=3"])
  })

  it("gives an unplanned rule its environment and no command", async () => {
    const planned = await GoExec.planRule("Go.Other", {}, await fixture(), goPath)
    expect(planned).toEqual({ env: toolchainEnv, outDirs: [], writeSet: [] })
    expect(host.calls).toEqual([])
  })
})
