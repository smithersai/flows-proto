import * as HttpClient from "@smthrs/kernel/HttpClient"
import { Effect } from "effect"
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import * as HttpPost from "../src/HttpPost.ts"

describe("HttpPost", () => {
  for (
    const [options, expected] of [
      [{}, "application/json"],
      [{ contentType: "text/csv" }, "text/csv"],
      [{ contentType: "text/csv", headers: { "Content-Type": "application/xml" } }, "application/xml"]
    ] as const
  ) {
    it(`sends ${expected} and preserves an empty response`, async () => {
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          expect(request.headers["content-type"]).toBe(expected)
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))
        })
      )
      const output = await Effect.runPromise(
        HttpPost.run({ url: "https://example.test/", body: "{}", ...options }).pipe(
          Effect.provideService(HttpClient.HttpClient, client)
        )
      )
      expect(output).toEqual({ status: 204, body: "", truncated: false })
    })
  }
})
