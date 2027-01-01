import { Option, Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import { describe, expect, it } from "vitest"
import * as GatewaySchema from "../src/GatewaySchema.ts"

const selector = { _tag: "workspace-runs" } as const
const cursor = { projection: "workspace-runs", runId: null, value: 0 } as const

// Each field can be absent or take any one of its listed values.
const combinations = (fields: Record<string, ReadonlyArray<unknown>>) => {
  let cases: Array<Record<string, unknown>> = [{}]
  for (const [name, values] of Object.entries(fields)) {
    cases = cases.flatMap((partial) => [partial, ...values.map((value) => ({ ...partial, [name]: value }))])
  }
  return cases
}

// In these finite domains each field has one valid representative. A
// matching record may also contain unrelated fields, which the decoder drops.
const contains = (input: Record<string, unknown>, required: Record<string, unknown>) =>
  Object.entries(required).every(([key, value]) => isDeepStrictEqual(input[key], value))

describe("GatewayFrame wire fields", () => {
  // Opaque row and delta payloads can be falsy, but their keys are required.
  const payloads = {
    "snapshot-start": { selector, cursor },
    row: { selector, cursor, row: null },
    "snapshot-end": { selector, cursor },
    delta: { selector, cursor, delta: false },
    heartbeat: { atMs: 0 },
    overflow: { message: "" },
    expired: { subscriptionId: "sub" },
    terminal: { message: "" },
    unauthorized: { message: "" },
    unknown: undefined
  } satisfies Record<GatewaySchema.GatewayFrame["_tag"] | "unknown", Record<string, unknown> | undefined>

  const cases = combinations({
    selector: [selector, { _tag: "node-output", runId: "run" }],
    cursor: [cursor, { ...cursor, value: "0" }],
    row: [null],
    delta: [false],
    atMs: [0, "0"],
    message: ["", 0],
    subscriptionId: ["sub", null]
  })
  const decode = Schema.decodeUnknownOption(GatewaySchema.GatewayFrame)

  it.each(Object.entries(payloads))("requires and retains just the fields of %s", (_tag, payload) => {
    // Five typed fields have three states each. Row and delta have two each.
    expect.assertions(3 ** 5 * 2 ** 2)
    for (const fields of cases) {
      const input = { _tag, ...fields }
      const valid = payload !== undefined && contains(fields, payload)
      const expected = valid ? { _tag, ...payload } : undefined
      const wire = JSON.stringify(input)
      expect(Option.getOrUndefined(decode(JSON.parse(wire))), wire).toStrictEqual(expected)
    }
  })
})

describe("subscription watch and tick", () => {
  const node = { _tag: "node-output", runId: "run", nodeId: "node" } as const
  const nodeCursor = { projection: "node-output", runId: "run", value: Number.MAX_SAFE_INTEGER } as const
  const request = {
    sessionId: "session",
    subscriptionId: "sub",
    selectors: [selector, node, node],
    cursors: [cursor, nodeCursor, nodeCursor]
  } satisfies GatewaySchema.SubscriptionWatch

  it("preserves order, repetition and cursor boundaries from watch through a JSON tick", () => {
    const watch = Schema.decodeUnknownSync(GatewaySchema.SubscriptionWatch)
    const encode = Schema.encodeSync(GatewaySchema.SubscriptionTick)
    const tick = Schema.decodeUnknownSync(GatewaySchema.SubscriptionTick)
    for (const input of [request, { ...request, selectors: [], cursors: [] }]) {
      const watched = watch(input)
      expect(watched).toStrictEqual(input)
      expect(tick(JSON.parse(JSON.stringify(encode(watched))))).toStrictEqual(input)
    }
  })

  it.each(
    [
      ["watch", GatewaySchema.SubscriptionWatch],
      ["tick", GatewaySchema.SubscriptionTick]
    ] as const
  )("rejects a whole %s when one field or middle array element is invalid", (_, schema) => {
    const decode = Schema.decodeUnknownOption(schema)
    // Include omission for each ID, the selectors array and the cursors array.
    expect.assertions(3 * 3 * 4 * 7)
    for (
      const input of combinations({
        sessionId: [request.sessionId, 0],
        subscriptionId: [request.subscriptionId, null],
        selectors: [request.selectors, selector, [selector, { ...node, nodeId: 0 }, node]],
        cursors: [
          request.cursors,
          cursor,
          [cursor, { projection: "node-output", value: 1 }, nodeCursor],
          [cursor, { ...nodeCursor, projection: "unknown" }, nodeCursor],
          [cursor, { ...nodeCursor, runId: 0 }, nodeCursor],
          [cursor, { ...nodeCursor, value: null }, nodeCursor]
        ]
      })
    ) {
      const expected = contains(input, request) ? request : undefined
      const wire = JSON.stringify(input)
      expect(Option.getOrUndefined(decode(JSON.parse(wire))), wire).toStrictEqual(expected)
    }
  })
})
