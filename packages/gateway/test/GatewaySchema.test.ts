import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as GatewaySchema from "../src/GatewaySchema.ts"

describe("GatewaySchema", () => {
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

  it("round-trips every declared gateway frame variant", () => {
    const selector: GatewaySchema.ProjectionSelector = { _tag: "run-summary", runId: "run-1" }
    const cursor: GatewaySchema.ProjectionCursor = {
      projection: "run-summary",
      runId: "run-1",
      value: 1
    }
    const frames: ReadonlyArray<GatewaySchema.GatewayFrame> = [
      { _tag: "snapshot-start", selector, cursor },
      { _tag: "row", selector, cursor, row: { id: "row-1" } },
      { _tag: "snapshot-end", selector, cursor },
      { _tag: "delta", selector, cursor, delta: { changed: true } },
      { _tag: "heartbeat", atMs: 10 },
      { _tag: "overflow", message: "buffer full" },
      { _tag: "expired", subscriptionId: "sub-1" },
      { _tag: "terminal", message: "closed" },
      { _tag: "unauthorized", message: "token expired" }
    ]
    const encode = Schema.encodeSync(GatewaySchema.GatewayFrame)
    const decode = Schema.decodeUnknownSync(GatewaySchema.GatewayFrame)

    for (const frame of frames) {
      expect(decode(JSON.parse(JSON.stringify(encode(frame))))).toEqual(frame)
    }
  })

  it("rejects unknown tags and missing selector identifiers", () => {
    const decode = Schema.decodeUnknownSync(GatewaySchema.ProjectionSelector)

    expect(() => decode({ _tag: "unknown-projection" })).toThrow()
    expect(() => decode({ _tag: "run-summary" })).toThrow()
    expect(() => decode({ _tag: "node-output", runId: "run-1" })).toThrow()
  })
})
