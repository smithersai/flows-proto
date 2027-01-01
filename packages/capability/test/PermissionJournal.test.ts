import { Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Capability, make } from "../src/Capability.ts"
import {
  evaluate,
  fromPlatformError,
  GrantStoreError,
  PermissionDenied,
  PermissionRequired,
  Rule,
  toPlatformError
} from "../src/Permission.ts"

describe("Permission journal payloads", () => {
  it("keeps ordered command exceptions and the configured veto after decoding rules", () => {
    const policy = Schema.decodeUnknownSync(Schema.Array(Schema.Array(Rule)))([
      [
        { effect: "deny", pattern: { action: "*", resource: "**" } },
        { effect: "ask", pattern: { action: "proc:*", resource: "build *" } },
        { effect: "deny", pattern: { action: "proc:spawn", resource: "build clean" } }
      ],
      [{ effect: "allow", pattern: { action: "proc:spawn", resource: "*" } }]
    ])
    const decision = (command: string) => evaluate(policy, make("proc:spawn", command))

    expect(decision("build")).toBe("allow")
    expect(decision("build test")).toBe("allow")
    expect(decision("build clean")).toBe("deny")
    expect(decision("builder")).toBe("deny")
  })

  it("rejects unknown decisions and incomplete patterns when decoding rules", () => {
    const decode = Schema.decodeUnknownResult(Rule)
    const pattern = { action: "proc:*", resource: "build *" }
    expect(decode({ effect: "allow_once", pattern })._tag).toBe("Failure")
    expect(decode({ effect: "allow", pattern: { action: pattern.action } })._tag).toBe("Failure")
  })

  const request = {
    _tag: "@smthrs/capability/PermissionRequired",
    code: "permission_required",
    requestId: "r\u2028one",
    runId: "",
    tier: "compensable",
    capability: { action: "fs:write", resource: "out:\r\nfile" },
    meta: { attempt: 0, flags: [false, null, ""] }
  }

  it("restores a typed request and preserves its fields through projection onto descriptor zero", () => {
    const restored = Schema.decodeUnknownSync(PermissionRequired)(request)
    expect(restored).toBeInstanceOf(PermissionRequired)
    expect(restored.capability).toBeInstanceOf(Capability)
    const projected = toPlatformError({ module: "FileSystem", method: "write", pathOrDescriptor: 0, error: restored })
    expect(projected.reason).toMatchObject({
      _tag: "PermissionDenied",
      pathOrDescriptor: 0,
      description: "permission_required: fs:write:out:\\r\\nfile (tier compensable, request r\\u2028one)"
    })
    expect(Option.getOrThrow(fromPlatformError(projected))).toBe(restored)
    expect(Schema.encodeSync(PermissionRequired)(restored)).toStrictEqual(request)
  })

  it("rejects pattern actions, mismatched codes and unknown tiers in recorded requests", () => {
    const decode = Schema.decodeUnknownResult(PermissionRequired)
    expect(decode({ ...request, capability: { ...request.capability, action: "fs:*" } })._tag).toBe("Failure")
    expect(decode({ ...request, code: "permission_denied" })._tag).toBe("Failure")
    expect(decode({ ...request, tier: "unknown" })._tag).toBe("Failure")
  })

  it("distinguishes a recorded denial from a request for the same capability", () => {
    const denial = {
      _tag: "@smthrs/capability/PermissionDenied",
      code: "permission_denied",
      capability: request.capability,
      reason: "outside\nworkspace"
    }
    const restored = Schema.decodeUnknownSync(PermissionDenied)(denial)
    expect(Schema.encodeSync(PermissionDenied)(restored)).toStrictEqual(denial)
    const decode = Schema.decodeUnknownResult(PermissionDenied)
    expect(decode({ ...denial, _tag: request._tag })._tag).toBe("Failure")
    expect(decode({ ...denial, code: request.code })._tag).toBe("Failure")
  })

  it.each(["duplicate_request", "request_not_found", "journal_failed", "store_closed", "invalid_resolution"])(
    "round trips grant-store code %s with its operation context",
    (code) => {
      const payload = { _tag: "@smthrs/capability/GrantStoreError", code, message: "persist\nrequest" }
      const restored = Schema.decodeUnknownSync(GrantStoreError)(payload)
      expect(Schema.encodeSync(GrantStoreError)(restored)).toStrictEqual(payload)
    }
  )

  it("rejects a permission denial code on a grant-store failure", () => {
    const decode = Schema.decodeUnknownResult(GrantStoreError)
    expect(decode({ _tag: "@smthrs/capability/GrantStoreError", code: "permission_denied" })._tag).toBe("Failure")
  })

  it("retains the underlying cause of a journal failure across JSON", () => {
    const failure = new GrantStoreError({ code: "journal_failed", cause: new Error("write failed") })
    const payload: unknown = JSON.parse(JSON.stringify(Schema.encodeSync(GrantStoreError)(failure)))
    const restored = Schema.decodeUnknownSync(GrantStoreError)(payload)
    expect(restored.code).toBe("journal_failed")
    expect(restored.cause).toMatchObject({ message: "write failed" })
  })
})
