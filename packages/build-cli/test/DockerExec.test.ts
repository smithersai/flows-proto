import * as Docker from "@smthrs/targets/Docker"
import * as Input from "@smthrs/targets/Input"
import * as Fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as DockerExec from "../src/DockerExec.ts"
import * as PackageTree from "../src/PackageTree.ts"

// Test planning without a daemon. Keep the Linux daemon and OCI integration checks in ChainExecution.
const binary = "/tools with spaces/docker"
const daemon = { exitCode: 0, output: "28.0" }
const build = { dockerfile: Input.file("Dockerfile"), context: "." }
const service = { label: "//app:worker", cwd: "/workspace" }

const probes = (info = daemon, builders = "") => {
  vi.spyOn(PackageTree, "findOnPath").mockReturnValue(binary)
  vi.spyOn(PackageTree, "probeVersion").mockResolvedValue({ exitCode: 0, output: "client" })
  return vi.spyOn(PackageTree, "probeCommand").mockImplementation(async (path, args) => {
    expect(path).toBe(binary)
    if (args[0] === "info") {
      expect(args).toEqual(["info", "--format", "{{.ServerVersion}}"])
      return info
    }
    expect(args).toEqual(["buildx", "ls"])
    return { exitCode: 0, output: builders }
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

it("prepares nested output directories and preserves previous archives", async () => {
  const root = await Fs.mkdtemp(join(tmpdir(), "docker outputs "))
  try {
    const outDirs = ["app/docker-image", "docker-image-release"]
    const archive = join(root, "app", "docker-image", "image.tar")
    await DockerExec.prepareOutputs(root, outDirs)
    await Fs.writeFile(archive, "cached")
    await DockerExec.prepareOutputs(root, outDirs)
    expect(await Fs.readFile(archive, "utf8")).toBe("cached")
    expect((await Fs.stat(join(root, "docker-image-release"))).isDirectory()).toBe(true)
  } finally {
    await Fs.rm(root, { recursive: true, force: true })
  }
})

describe("Docker tool discovery", () => {
  it("reports a missing CLI without trying to contact it", async () => {
    const probe = probes()
    vi.mocked(PackageTree.findOnPath).mockReturnValue(undefined)
    expect(await DockerExec.resolveDocker()).toEqual({
      ok: false,
      refusal: "host binary \"docker\" is not present on PATH",
      identity: { tag: "Docker", absent: true }
    })
    expect(PackageTree.probeVersion).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
  })

  it.each([
    ["  daemon unavailable\n", "daemon unavailable"],
    ["   ", "exit 17"]
  ])("reports an unavailable daemon without probing builders (%s)", async (output, reason) => {
    const probe = probes({ exitCode: 17, output })
    const refusal = "docker daemon did not answer \"docker info\": " + reason
    const plan = await DockerExec.plan({ rule: "Docker.Build", packagePath: "", attrs: build })
    expect(plan).toMatchObject({ refusal, outDirs: [] })
    expect(plan.argv).toBeUndefined()
    expect(await DockerExec.serviceSpec({ ...service, attrs: { image: "fixture" } })).toEqual({ error: refusal })
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it("selects a container builder, strips the active marker and preserves argument boundaries", async () => {
    probes(daemon, "default docker\nlocal* docker-container\n")
    const result = await DockerExec.plan({
      rule: "Docker.Build",
      packagePath: "apps/worker",
      attrs: {
        ...build,
        context: "//assets",
        platforms: ["linux/amd64", "linux/arm64"],
        buildArgs: { TITLE: "two words", COUNT: 0, DEBUG: false }
      }
    })
    expect(result.argv).toEqual([
      binary,
      "buildx",
      "build",
      "--builder",
      "local",
      "--file",
      "apps/worker/Dockerfile",
      "--platform",
      "linux/amd64,linux/arm64",
      "--build-arg",
      "COUNT=0",
      "--build-arg",
      "DEBUG=false",
      "--build-arg",
      "TITLE=two words",
      "--output",
      "type=oci,dest=apps/worker/docker-image/image.tar",
      "assets"
    ])
    expect(result.outDirs).toEqual(["apps/worker/docker-image"])
    expect(result.toolchain).toMatchObject({ builder: "local", daemon })
  })

  it("omits optional build flags on the default driver", async () => {
    probes(daemon, "default* docker")
    const result = await DockerExec.plan({ rule: "Docker.Build", packagePath: "", attrs: build })
    expect(result.argv).toEqual([
      binary,
      "buildx",
      "build",
      "--file",
      "Dockerfile",
      "--output",
      "type=oci,dest=docker-image/image.tar",
      "."
    ])
  })

  it.each([true, false])("sanitizes the bake directory without changing the target (builder %s)", async (selected) => {
    probes(daemon, selected ? "builder docker-container" : "")
    const result = await DockerExec.plan({
      rule: "Docker.Bake",
      packagePath: "app",
      attrs: { config: Input.file("bake.hcl"), target: "release/linux" }
    })
    expect(result.outDirs).toEqual(["app/docker-image-release-linux"])
    expect(result.argv).toEqual([
      binary,
      "buildx",
      "bake",
      ...(selected ? ["--builder", "builder"] : []),
      "--file",
      "app/bake.hcl",
      "--set",
      "release/linux.output=type=oci,dest=app/docker-image-release-linux/image.tar",
      "release/linux"
    ])
  })

  it("rejects unresolved values and preserves a valid stamp for later substitution", async () => {
    probes()
    const image = Docker.Build(build)
    const push = (tags: ReadonlyArray<unknown>) =>
      DockerExec.plan({
        rule: "Docker.Push",
        packagePath: "app",
        attrs: { image, registry: "registry.invalid", name: "demo", tags, approval: "required" }
      })
    const refused = await push([{ _tag: "Stamp", name: 0 }])
    expect(refused.argv).toBeUndefined()
    expect(refused.refusal).toContain("Docker.Push tags")
    const stamp = { _tag: "Stamp", name: "version" }
    const marker = Buffer.from(JSON.stringify({ name: "docker-tag", value: stamp })).toString("base64url")
    expect((await push([stamp])).argv).toEqual([binary, "push", "registry.invalid/demo:{smthrs:stamp:" + marker + "}"])
    const bad = await DockerExec.plan({
      rule: "Docker.Build",
      packagePath: "app",
      attrs: { ...build, buildArgs: { REVISION: null } }
    })
    expect(bad.argv).toBeUndefined()
    expect(bad.refusal).toContain("buildArgs.REVISION")
  })
})

describe("Docker service planning", () => {
  it("orders flags, scopes exec probes and cleans up only its named container", async () => {
    probes()
    const name = DockerExec.containerName(service.label)
    const spec = await DockerExec.serviceSpec({
      ...service,
      attrs: {
        image: "fixture",
        tag: "dev",
        ports: { "80": 8080, "443": 8443 },
        env: { TITLE: "two words", MODE: "test" },
        volumes: { logs: "/logs", assets: "/data" },
        readiness: { exec: ["probe", "--wait"], timeout: "4s" },
        health: { interval: "1s", failures: 2 },
        stop: { signal: "SIGINT", grace: "2s" },
        init: [["seed", "first"], ["check"]],
        command: ["run", "two words"]
      }
    })
    const remove = [[binary, "rm", "-f", name]]
    expect(spec).toEqual({
      key: service.label,
      cwd: service.cwd,
      argv: [
        binary,
        "run",
        "--rm",
        "--name",
        name,
        "-p",
        "8443:443",
        "-p",
        "8080:80",
        "-e",
        "MODE=test",
        "-e",
        "TITLE=two words",
        "-v",
        "assets:/data",
        "-v",
        "logs:/logs",
        "fixture:dev",
        "run",
        "two words"
      ],
      readiness: { exec: [binary, "exec", name, "probe", "--wait"], timeout: "4s" },
      health: { interval: "1s", failures: 2 },
      stop: { signal: "SIGINT", grace: "2s" },
      init: [[binary, "exec", name, "seed", "first"], [binary, "exec", name, "check"]],
      prepare: remove,
      cleanup: remove
    })
  })

  it("leaves port probes on the host and omits absent options", async () => {
    probes()
    const attrs = { image: "fixture" }
    const argv = [binary, "run", "--rm", "--name", DockerExec.containerName(service.label), "fixture"]
    expect(await DockerExec.serviceSpec({ ...service, attrs })).toMatchObject({ argv, init: [], readiness: undefined })
    const readiness = { port: 8080 }
    expect(await DockerExec.serviceSpec({ ...service, attrs: { ...attrs, readiness } })).toMatchObject({
      argv,
      readiness
    })
  })
})
