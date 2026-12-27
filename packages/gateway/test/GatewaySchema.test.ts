import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as GatewaySchema from "../src/GatewaySchema.ts"

describe("GatewaySchema projection selectors", () => {
  it("round-trips every declared selector variant", () => {
    const selectors: ReadonlyArray<GatewaySchema.ProjectionSelector> = [
      { _tag: "workspace-runs" },
      { _tag: "run-summary", runId: "run-1" },
      { _tag: "run-events", runId: "run-1" },
      { _tag: "transcript", runId: "run-1" },
      { _tag: "run-tree", runId: "run-1" },
      { _tag: "plan-cards" },
      { _tag: "approvals" },
      { _tag: "node-output", runId: "run-1", nodeId: "node-1" }
    ]

    const encode = Schema.encodeSync(GatewaySchema.ProjectionSelector)
    const decode = Schema.decodeUnknownSync(GatewaySchema.ProjectionSelector)

    for (const selector of selectors) {
      expect(decode(encode(selector))).toEqual(selector)
    }
  })

  it("rejects unknown tags and missing selector identifiers", () => {
    const decode = Schema.decodeUnknownSync(GatewaySchema.ProjectionSelector)

    expect(() => decode({ _tag: "unknown-projection" })).toThrow()
    expect(() => decode({ _tag: "run-summary" })).toThrow()
    expect(() => decode({ _tag: "node-output", runId: "run-1" })).toThrow()
  })
})
