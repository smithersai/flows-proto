import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import * as AgentTarget from "../src/AgentTarget.ts"
import * as Cargo from "../src/Cargo.ts"
import * as Target from "../src/Target.ts"

describe("Cargo check and target forms", () => {
  it("refuses package-only attrs without a crate selector", () => {
    expect(() => Cargo.Test({ noRun: true })).toThrow("Cargo.Test requires exactly one of")
    expect(() => Cargo.Clippy({ lib: true })).toThrow("Cargo.Clippy requires exactly one of")
  })

  it("keeps BUILD-era options as checks", () => {
    expect(Cargo.Test({ locked: false })).toMatchObject({ name: "test", locked: false })
    expect(Cargo.Clippy()).toMatchObject({ name: "clippy", locked: true })
    expect(Cargo.Clippy({ locked: false })).toMatchObject({ name: "clippy", locked: false })
  })

  it("builds the target when a selector is present", () => {
    expect(Target.metadata(Cargo.Clippy({ workspace: true, lib: true })).target).toBe("Cargo.Clippy")
  })
})

describe("Cargo.binaries", () => {
  it.each([
    [{}, "target/debug/x"],
    [{ profile: "dev" }, "target/debug/x"],
    [{ profile: "test" }, "target/debug/x"],
    [{ profile: "release" }, "target/release/x"],
    [{ profile: "bench" }, "target/release/x"],
    [{ profile: "dist" }, "target/dist/x"],
    [{ target: "aarch64-apple-darwin" }, "target/aarch64-apple-darwin/debug/x"],
    [{ profile: "release", target: "aarch64-apple-darwin" }, "target/aarch64-apple-darwin/release/x"]
  ])("resolves %j to %s", (attrs, path) => {
    expect(Cargo.binaries({ bins: ["x"], ...attrs })).toEqual([path])
  })
})

describe("Cargo.manifestFacts", () => {
  it("reads keys set directly in [package.metadata]", () => {
    const { metadata } = Cargo.manifestFacts("[package]\nname = \"a\"\n[package.metadata]\nskip = true\n")
    expect(metadata).toEqual({ skip: true })
    expect(Cargo.metadataMatches(metadata, { skip: true })).toBe(true)
  })
})

describe("Agent maxRounds", () => {
  it("accepts only whole rounds for Diff and Pr", () => {
    const diff = Schema.is(AgentTarget.DiffAttrs.fields.maxRounds)
    const pr = Schema.is(AgentTarget.PrAttrs.fields.maxRounds)
    expect([diff(2.5), pr(2.5)]).toEqual([false, false])
    expect([diff(2), pr(2)]).toEqual([true, true])
  })
})
