import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { makeContentStore } from "../index.ts"
import { maxArtifactBodyBytes } from "../protocol.ts"

const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex")
const digestBytes = (digest: string): ArrayBuffer =>
  Uint8Array.from(digest.match(/.{2}/g)!, (pair) => Number.parseInt(pair, 16)).buffer

const object = (
  key: string,
  options: { readonly checksum?: ArrayBuffer; readonly body?: ReadableStream }
): R2ObjectBody =>
  ({
    body: options.body ?? new Response("artifact").body!,
    checksums: options.checksum === undefined ? {} : { sha256: options.checksum },
    key,
    size: 8
  }) as unknown as R2ObjectBody

describe("R2 content store", () => {
  it.each([
    { field: "key", value: digestOf("different") },
    { field: "size", value: -1 },
    { field: "size", value: 0.5 },
    { field: "size", value: maxArtifactBodyBytes + 1 }
  ])("rejects invalid $field metadata ($value) on both reads and presence checks", async ({ field, value }) => {
    const digest = digestOf("artifact")
    const invalid = { ...object(digest, { checksum: digestBytes(digest) }), [field]: value }
    const bucket = {
      get: async () => invalid,
      head: async () => invalid
    } as unknown as R2Bucket
    const store = makeContentStore(bucket)

    await expect(store.get(digest)).rejects.toThrow(/outside the content-store invariant/)
    await expect(store.has(digest)).rejects.toThrow(/outside the content-store invariant/)
  })

  it("refuses reads and presence claims without a verified provider checksum", async () => {
    const digest = digestOf("artifact")
    const legacy = object(digest, {})
    const bucket = {
      get: async () => legacy,
      head: async () => legacy
    } as unknown as R2Bucket
    const store = makeContentStore(bucket)

    await expect(store.get(digest)).rejects.toThrow(/without a SHA-256 checksum/)
    await expect(store.has(digest)).rejects.toThrow(/without a SHA-256 checksum/)
  })

  it("refuses a provider checksum that does not match the content address", async () => {
    const digest = digestOf("artifact")
    const corrupt = object(digest, { checksum: digestBytes("0".repeat(64)) })
    const bucket = { head: async () => corrupt } as unknown as R2Bucket

    await expect(makeContentStore(bucket).has(digest)).rejects.toThrow(/mismatched SHA-256 checksum/)
  })

  it("repairs an invalid object with already address-verified request bytes", async () => {
    const bytes = Uint8Array.from(new TextEncoder().encode("artifact"))
    const digest = digestOf("artifact")
    const legacy = object(digest, {})
    const repaired = object(digest, { checksum: digestBytes(digest) })
    const puts: Array<R2PutOptions | undefined> = []
    const bucket = {
      head: async () => legacy,
      put: async (_key: string, _body: unknown, options?: R2PutOptions) => {
        puts.push(options)
        return puts.length === 1 ? null : repaired
      }
    } as unknown as R2Bucket

    await expect(makeContentStore(bucket).put(digest, bytes)).resolves.toBe("inserted")
    expect(puts).toHaveLength(2)
    expect(puts[0]?.onlyIf).toBeDefined()
    expect(puts[1]?.onlyIf).toBeUndefined()
    expect(Array.from(puts[1]?.sha256 as Uint8Array)).toEqual(Array.from(new Uint8Array(digestBytes(digest))))
  })

  it.each([1, 2, 3, null])("handles a conditional miss with visibility on attempt %s", async (visibleAt) => {
    const digest = digestOf("artifact")
    const verified = object(digest, { checksum: digestBytes(digest) })
    const calls: Array<string> = []
    let heads = 0
    const bucket = {
      put: async (key: string, _body: unknown, options: R2PutOptions) => {
        expect(key).toBe(digest)
        expect((options.onlyIf as Headers).get("if-none-match")).toBe("*")
        calls.push("put")
        return null
      },
      head: async (key: string) => {
        expect(key).toBe(digest)
        calls.push("head")
        heads += 1
        return heads === visibleAt ? verified : null
      }
    } as unknown as R2Bucket

    const bytes = Uint8Array.from(new TextEncoder().encode("artifact"))
    const result = makeContentStore(bucket).put(digest, bytes)
    if (visibleAt === null) {
      await expect(result).rejects.toThrow(/conditional publication lost its object repeatedly/)
    } else {
      await expect(result).resolves.toBe("present")
    }
    expect(calls).toEqual(Array.from({ length: visibleAt ?? 3 }, () => ["put", "head"]).flat())
  })

  it("streams a checksum-verified object body unchanged", async () => {
    const digest = digestOf("artifact")
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("arti"))
        controller.enqueue(new TextEncoder().encode("fact"))
        controller.close()
      }
    })
    const verified = object(digest, { checksum: digestBytes(digest), body })
    const bucket = { get: async () => verified } as unknown as R2Bucket

    const result = await makeContentStore(bucket).get(digest)
    expect(result?.body).toBe(body)
    await expect(new Response(result?.body).text()).resolves.toBe("artifact")
  })
})
