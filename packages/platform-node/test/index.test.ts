/** Barrel parity with the platform-browser and platform-bun packages. */
import { describe, expect, it } from "@effect/vitest"
import type { Jj } from "@smthrs/jj"
import type { FileSystem } from "effect/FileSystem"
import type { Layer } from "effect/Layer"
import type { Path } from "effect/Path"
import type { HttpClient } from "effect/unstable/http/HttpClient"
import type { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { expectTypeOf } from "vitest"
import * as Index from "../src/index.ts"
import * as NodeHost from "../src/NodeHost.ts"

describe("@smthrs/platform-node barrel", () => {
  it("re-exports every module as a namespace", () => {
    expect(Object.keys(Index)).toEqual(["NodeHost"])
    expect(Index.NodeHost.layer).toBe(NodeHost.layer)
  })

  it("provides exactly the five host services without additional requirements", () => {
    type Services = FileSystem | Path | ChildProcessSpawner | HttpClient | Jj
    expectTypeOf(NodeHost.layer).toEqualTypeOf<Layer<Services>>()
  })
})
