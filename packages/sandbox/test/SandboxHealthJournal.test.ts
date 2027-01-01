import { Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { ProviderError } from "../src/RemoteChildProcessSpawner/ProviderError.ts"
import * as SandboxHealth from "../src/SandboxHealth/index.ts"

// An undefined entry represents an absent field on the wire, distinct from JSON null.
const messages = [undefined, null, false, 0, "", "disconnected\n再試行"]
const record = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))

describe("sandbox journal decoding", () => {
  it("requires the fields of the selected health variant and drops fields belonging to other variants", () => {
    const decode = Schema.decodeUnknownOption(SandboxHealth.HealthState)
    const encode = Schema.encodeSync(SandboxHealth.HealthState)

    for (const _tag of [undefined, null, "Healthy", "Unhealthy", "healthy", "Unknown"]) {
      for (const component of [undefined, null, "sandbox", "worker"]) {
        for (const reason of [undefined, null, "ping_failed", "unresponsive", "timeout"]) {
          for (const message of messages) {
            const fields = record({ _tag, component, reason, message })
            const decoded = decode({ ...fields, revision: 2 })
            const valid = _tag === "Healthy" || (
              _tag === "Unhealthy" && component === "sandbox" &&
              (reason === "ping_failed" || reason === "unresponsive") &&
              (message === undefined || typeof message === "string")
            )
            const context = JSON.stringify(fields)
            expect(Option.isSome(decoded), context).toBe(valid)
            if (Option.isSome(decoded)) {
              expect(encode(decoded.value), context).toStrictEqual(_tag === "Healthy" ? { _tag } : fields)
            }
          }
        }
      }
    }
  })

  it("requires a provider code and string message while preserving opaque causes", () => {
    const decode = Schema.decodeUnknownOption(ProviderError)
    const encode = Schema.encodeSync(ProviderError)
    const tag = "@smthrs/sandbox/RemoteChildProcessSpawner/ProviderError"
    const codes = new Set(["aborted", "timeout", "unavailable", "spawn_error", "unknown"])

    for (const _tag of [undefined, null, tag, "ProviderError"]) {
      for (const code of [...codes, undefined, null, "ping_failed"]) {
        for (const message of messages) {
          for (const cause of [undefined, null, false, { attempts: [1, 2] }]) {
            const fields = record({ _tag, code, message, cause })
            const decoded = decode({ ...fields, revision: 2 })
            const valid = _tag === tag && typeof code === "string" && codes.has(code) && typeof message === "string"
            const context = JSON.stringify(fields)
            expect(Option.isSome(decoded), context).toBe(valid)
            if (Option.isSome(decoded)) expect(encode(decoded.value), context).toStrictEqual(fields)
          }
        }
      }
    }
  })
})
