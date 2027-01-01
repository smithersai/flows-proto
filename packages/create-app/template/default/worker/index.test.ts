import { expect, it, vi } from "vitest"
import worker from "./index.ts"

// Include private fields and non-alphabetical discovery order in the route fixture.
vi.mock("../routes.gen.ts", () => ({
  paneNames: ["summary", "message"],
  flows: [
    { id: "review", file: "flows/review/flow.ts", agent: { seat: "example" }, tools: ["ui"] },
    { id: "chat", file: "flows/chat/flow.ts", spec: { chat: true }, sandbox: { limits: {} } }
  ]
}))

const origin = "https://app.test"
const noAssets = {
  async fetch(): Promise<Response> {
    throw new Error("An API request reached the asset binding")
  }
}

// Model paths by segment. Only an exact API prefix and an empty tail
// allow a terminal to select an endpoint. The asset binding returns 204.
function* paths() {
  const terminals = [
    ["routes", 200],
    ["turn", 501],
    ["routes.json", 204],
    ["turns", 204],
    ["Routes", 204],
    ["TURN", 204],
    ["", 204]
  ] as const
  for (const prefix of ["api", "API", "app", ""]) {
    for (const [terminal, status] of terminals) {
      for (const tail of ["", "/", "/more"]) {
        yield {
          path: `/${prefix}/${terminal}${tail}`,
          expected: prefix === "api" && tail === "" ? status : 204
        }
      }
    }
  }
}

it.each(["GET", "POST"])("dispatches %s by complete path regardless of query", async (method) => {
  const asset = new Response(null, { status: 204 })
  for (const { path, expected } of paths()) {
    for (const query of ["", "?next=/api/routes&action=/api/turn"]) {
      const request = new Request(origin + path + query, { method })
      const fetch = vi.fn(async (_input: Request) => asset)
      const response = await worker.fetch(request, { APP_NAME: "example", ASSETS: { fetch } })
      expect(response.status, request.url).toBe(expected)
      expect(fetch, request.url).toHaveBeenCalledTimes(expected === 204 ? 1 : 0)
      if (expected === 204) {
        expect(fetch.mock.calls[0][0], request.url).toBe(request)
        expect(response, request.url).toBe(asset)
      }
    }
  }
})

it("reports the current app and only public route metadata in discovery order", async () => {
  const response = await worker.fetch(new Request(`${origin}/api/routes?format=json`), {
    APP_NAME: 'Demo "β"',
    ASSETS: noAssets
  })
  expect(response.headers.get("content-type")).toBe("application/json")
  expect(await response.json()).toStrictEqual({
    app: 'Demo "β"',
    panes: ["summary", "message"],
    flows: [
      { id: "review", file: "flows/review/flow.ts" },
      { id: "chat", file: "flows/chat/flow.ts" }
    ]
  })
})

it("gives the chat composer an explicit JSON failure until the turn host is wired", async () => {
  const request = new Request(`${origin}/api/turn`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ flow: "chat", payload: { message: "hello" } })
  })
  const response = await worker.fetch(request, { APP_NAME: "example", ASSETS: noAssets })
  expect(response.status).toBe(501)
  expect(response.headers.get("content-type")).toBe("application/json")
  expect(await response.json()).toMatchObject({
    error: "not_implemented",
    message: expect.stringContaining("layerFor")
  })
})

it("forwards an unmatched POST body intact and preserves the asset response", async () => {
  const request = new Request(`${origin}/api/turn/preview?mode=raw`, { method: "POST", body: "preview β" })
  const response = await worker.fetch(request, {
    APP_NAME: "example",
    ASSETS: {
      async fetch(input) {
        return new Response(await input.text(), { status: 202, headers: { "x-source": "assets" } })
      }
    }
  })
  expect(response.status).toBe(202)
  expect(response.headers.get("x-source")).toBe("assets")
  expect(await response.text()).toBe("preview β")
})
