/**
 * The owner identity port: what the default mints on a host with a process,
 * what it mints on one without (a browser tab), and that a composition can
 * pin the whole token instead.
 *
 * @since 0.1.0
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { describe, expect, it } from "@effect/vitest"
import * as Crypto from "effect/Crypto"
import * as Effect from "effect/Effect"
import * as OwnerIdentity from "../src/OwnerIdentity.ts"

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Builds the incarnation source over the node `Crypto` implementation. */
const incarnation = (pid: number | undefined) =>
  Effect.map(Crypto.Crypto, (crypto) => OwnerIdentity.makeIncarnation(pid, crypto)).pipe(
    Effect.provide(NodeCrypto.layer)
  )

describe("OwnerIdentity", () => {
  it.effect("mints the reported process id and a fresh nonce per call", () =>
    Effect.gen(function*() {
      const identity = yield* incarnation(4242)
      const first = yield* (identity.ownerId("some-host"))
      const second = yield* (identity.ownerId("some-host"))

      expect(first.hostId).toBe("some-host")
      expect(first.pid).toBe(4242)
      expect(first.nonce).toMatch(uuid)
      // The nonce is what makes two incarnations on one host distinguishable,
      // so it must never repeat — that is the whole fencing guarantee.
      expect(second.nonce).not.toBe(first.nonce)
    }))

  it.effect("draws an incarnation number on a host with no process (a browser tab)", () =>
    Effect.gen(function*() {
      const identity = yield* incarnation(undefined)
      const owner = yield* (identity.ownerId("tab-host"))

      expect(Number.isSafeInteger(owner.pid)).toBe(true)
      expect(owner.pid).toBeGreaterThanOrEqual(0)
      expect(owner.nonce).toMatch(uuid)
    }))

  it.effect("provides the platform default through the layer", () =>
    Effect.gen(function*() {
      const owner = yield* (
        Effect.flatMap(OwnerIdentity.OwnerIdentity, (identity) => identity.ownerId("layer-host")).pipe(
          Effect.provide(OwnerIdentity.layer),
          Effect.provide(NodeCrypto.layer)
        )
      )

      // The suite runs on node, so the default reports this process.
      expect(owner).toEqual({ hostId: "layer-host", pid: process.pid, nonce: owner.nonce })
      expect(owner.nonce).toMatch(uuid)
    }))

  it.effect("lets a composition pin the whole token", () =>
    Effect.gen(function*() {
      const pinned = { hostId: "pinned-host", pid: 7, nonce: "pinned-nonce" }
      const owner = yield* (
        Effect.flatMap(OwnerIdentity.OwnerIdentity, (identity) => identity.ownerId("ignored")).pipe(
          Effect.provide(OwnerIdentity.layerConstant(pinned))
        )
      )

      expect(owner).toEqual(pinned)
    }))

  it.effect("preserves pid zero when issuing an owner id", () =>
    Effect.gen(function*() {
      const crypto = Crypto.make({
        randomBytes: (length) => new Uint8Array(length),
        digest: () => Effect.die("unused")
      })
      const owner = yield* OwnerIdentity.makeIncarnation(0, crypto).ownerId("zero-host")
      expect(owner).toEqual({ hostId: "zero-host", pid: 0, nonce: "00000000-0000-4000-8000-000000000000" })
    }))
})
