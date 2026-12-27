import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { settledMessage } from "../src/ModelEvent.ts"
import { ModelRequest } from "../src/ModelRequest.ts"
import { protocol } from "../src/OpenAIResponses.ts"

const request = ModelRequest.make({ modelId: "fixture", system: [], messages: [], tools: [], params: {} })
const { stream } = protocol
const decode = Schema.decodeUnknownSync(stream.event)

describe("OpenAI Responses terminal events", () => {
  it.each([
    ["content_filter", "content-filter"],
    ["max_output_tokens", "length"]
  ])("emits usage before settling once for %s", (reason, stopReason) => {
    const created = decode(JSON.stringify({ type: "response.created", response: { id: "first" } }))
    const [state] = Effect.runSync(stream.step(stream.initial(request), created))
    const event = decode(JSON.stringify({
      type: "response.incomplete",
      response: {
        incomplete_details: { reason },
        usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 }
      }
    }))
    const [final, events] = Effect.runSync(stream.step(state, event))
    expect(events.map((entry) => entry.type)).toEqual(["usage", "settle"])
    const settled = settledMessage(events)
    expect(settled.message).toMatchObject({ responseId: "first", stopReason })
    expect(settled.usage).toEqual({ inputTokens: 3, outputTokens: 0, totalTokens: 3 })
    expect(Effect.runSync(stream.step(final, event))[1]).toEqual([])
  })

  it("keeps the length fallback when details and usage are absent", () => {
    const event = decode(JSON.stringify({ type: "response.incomplete", response: { id: "partial" } }))
    const [, events] = Effect.runSync(stream.step(stream.initial(request), event))
    expect(events).toEqual([{ type: "settle", stopReason: "length", responseId: undefined }])
  })

  it("keeps the completion ID and usage for a normal completion", () => {
    const event = decode(JSON.stringify({
      type: "response.completed",
      response: { id: "complete", usage: { total_tokens: 7 } }
    }))
    const [, events] = Effect.runSync(stream.step(stream.initial(request), event))
    expect(events).toEqual([
      { type: "usage", totalTokens: 7 },
      { type: "settle", stopReason: "stop", responseId: "complete" }
    ])
  })

  it("preserves a streamed error message when the provider code is null", () => {
    const event = decode(JSON.stringify({ type: "error", message: "Server error", code: null, param: null }))
    const error = Effect.runSync(Effect.flip(stream.step(stream.initial(request), event)))
    expect(error.message).toBe("Server error")
    expect(error.providerCode).toBeUndefined()
  })
})
