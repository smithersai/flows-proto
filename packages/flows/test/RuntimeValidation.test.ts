import * as Layer from "effect/Layer"
import { describe, expect, it } from "vitest"
import * as CloudflareRuntime from "../src/CloudflareRuntime.ts"
import * as NodeRuntime from "../src/NodeRuntime.ts"

// Probe the boundary between decoding the configuration and wiring the host.
// A different exception (including an error constructing a store) must fail.
const deferred = Layer.suspend(() => {
  throw new Error("unexpected layer acquisition")
})
const storageRead = new Error("storage accessed")

// Widen inputs only here to exercise callers coming from plain JavaScript.
const options = (owner: unknown, filename?: unknown) => ({
  filename,
  owner,
  get storage(): never {
    throw storageRead
  },
  get isAlive(): never {
    throw new Error("unexpected liveness access")
  }
})

const invalid: ReadonlyArray<unknown> = [undefined, null, false, 0, [], {}, ""]
const valid = ["x", " ", "東京"]
const malformedOwners = [undefined, null, false, 0, [], {}, ...invalid.map((hostId) => ({ hostId }))]
const validOwners = valid.map((hostId) => ({ hostId }))

const ownerProblem = (owner: unknown) => {
  if (typeof owner !== "object" || owner === null || Array.isArray(owner)) return "owner"
  if (!("hostId" in owner) || typeof owner.hostId !== "string" || owner.hostId.length === 0) return "hostId"
  return undefined
}

const schemaError = (field: string) =>
  expect.objectContaining({
    _tag: "SchemaError",
    message: expect.stringContaining(field)
  })

describe("runtime configuration before acquisition", () => {
  it("reports a schema error for malformed filenames passed directly to NodeRuntime.storage", () => {
    for (const filename of invalid) {
      expect(() => NodeRuntime.storage(filename as string)).toThrow(expect.objectContaining({ _tag: "SchemaError" }))
    }
  })

  for (const method of ["make", "layer"] as const) {
    it(`NodeRuntime.${method} identifies the invalid field for every single-fault configuration`, () => {
      const check = (filename: unknown, owner: unknown, field: string) => {
        const input = options(owner, filename) as NodeRuntime.Options
        expect(() => NodeRuntime[method](input, deferred, deferred, deferred), JSON.stringify({ filename, owner }))
          .toThrow(schemaError(field))
      }
      for (const filename of valid) {
        for (const owner of malformedOwners) check(filename, owner, ownerProblem(owner)!)
      }
      for (const filename of invalid) {
        for (const owner of validOwners) check(filename, owner, "filename")
      }
    })

    it(`CloudflareRuntime.${method} reads storage only after accepting a nonempty host id`, () => {
      for (const owner of [...malformedOwners, ...validOwners]) {
        const input = options(owner) as CloudflareRuntime.Options
        const problem = ownerProblem(owner)
        expect(() => CloudflareRuntime[method](input, deferred, deferred, deferred), JSON.stringify({ owner }))
          .toThrow(problem === undefined ? storageRead : schemaError(problem))
      }
    })
  }
})
