import { expect, test } from "bun:test"
import { Router } from "./routes"

test("replacing a route keeps its priority and leaves other methods alone", () => {
  const replacement = () => new Response("replacement")
  const post = () => new Response("post")
  const router = new Router()
    .add("GET", "/repos/:id", () => new Response("placeholder"))
    .add("POST", "/repos/:id", post)
    .add("GET", "/repos/:fallback", () => new Response("fallback"))
    .add("GET", "/repos/:id", replacement)

  expect(router.match("GET", "/repos/main")?.handler).toBe(replacement)
  expect(router.match("POST", "/repos/main")?.handler).toBe(post)
  expect(router.match("DELETE", "/repos/main")).toBeUndefined()
  expect(router.knows("/repos/main")).toBe(true)
})

test("path segments round-trip independently and are decoded exactly once", () => {
  const router = new Router().add("GET", "/repos/:id/refs/:ref", () => new Response())
  const values = ["main", "release/v2", "%2F", "a b", "a+b", "?#", "café", "東京", "🌱"]
  for (const id of values) {
    for (const ref of values) {
      const path = `/repos/${encodeURIComponent(id)}/refs/${encodeURIComponent(ref)}`
      expect(router.knows(path)).toBe(true)
      expect(router.match("GET", path)?.params).toEqual({ id, ref })
    }
  }
  expect(router.match("GET", "/repos/main/refs/release/v2")).toBeUndefined()
  expect(router.knows("/repos/main/refs/release/v2")).toBe(false)
})
