import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as Embedding from "../src/Embedding.ts"

const embeddingService = Effect.service(Embedding.Embedding)

describe("Embedding", () => {
  it("preserves ordered batches and supports single embed", async () => {
    const service = Embedding.make((inputs) => Effect.succeed(inputs.map((_, index) => [index, 1])))
    const result = await Effect.runPromise(service.embedMany(["a", "b"]))
    expect(result.embeddings.map(({ vector }) => vector)).toEqual([[0, 1], [1, 1]])
    await expect(Effect.runPromise(service.embed("a"))).resolves.toEqual({ vector: [0, 1] })
  })

  it("provides deterministic fake vectors and rejects malformed batches", async () => {
    const service = Embedding.make((inputs) => Effect.succeed(inputs.length === 1 ? [] : inputs.map(() => [1])))
    await expect(Effect.runPromise(service.embed("bad"))).rejects.toMatchObject({ code: "embedding_unavailable" })
    const fake = await Effect.runPromise(Embedding.makeNoop().embedMany([]))
    expect(fake.embeddings).toEqual([])
  })

  it("copies every returned vector so a provider cannot mutate a stored embedding", async () => {
    const mutable = [1, 2]
    const provider = Embedding.make(() => Effect.succeed([mutable]))
    const response = await Effect.runPromise(provider.embed("a"))
    mutable[0] = 99
    expect(response.vector).toEqual([1, 2])
  })

  it("provides the injected batch provider through its layer", async () => {
    const embedded = await Effect.runPromise(
      embeddingService.pipe(
        Effect.flatMap((embedding) => embedding.embed("four")),
        Effect.provide(Embedding.layer((inputs) => Effect.succeed(inputs.map((input) => [input.length]))))
      )
    )
    expect(embedded).toEqual({ vector: [4] })
  })

  it("reports the unavailable provider for every non-empty request", async () => {
    const noop = Embedding.makeNoop()
    const single = await Effect.runPromise(Effect.flip(noop.embed("x")))
    const batch = await Effect.runPromise(Effect.flip(noop.embedMany(["x", "y"])))
    const layered = await Effect.runPromise(
      embeddingService.pipe(
        Effect.flatMap((embedding) => Effect.flip(embedding.embed("x"))),
        Effect.provide(Embedding.layerNoop)
      )
    )
    expect([single, batch, layered].map((error) => [error.code, error.message])).toEqual([
      ["embedding_unavailable", "no embedding provider is configured"],
      ["embedding_unavailable", "no embedding provider is configured"],
      ["embedding_unavailable", "no embedding provider is configured"]
    ])
  })

  it("serves fake vectors from a list and from a function, and pads an absent index", async () => {
    const listed = await Effect.runPromise(
      embeddingService.pipe(
        Effect.flatMap((embedding) => embedding.embedMany(["a", "b"])),
        Effect.provide(Embedding.layerFake([[1, 0], [0, 1]]))
      )
    )
    const computed = await Effect.runPromise(
      embeddingService.pipe(
        Effect.flatMap((embedding) => embedding.embed("abc")),
        Effect.provide(Embedding.layerFake((input, index) => [input.length, index]))
      )
    )
    const short = await Effect.runPromise(
      embeddingService.pipe(
        Effect.flatMap((embedding) => Effect.flip(embedding.embedMany(["a", "b"]))),
        Effect.provide(Embedding.layerFake([[1, 0]]))
      )
    )
    expect(listed.embeddings.map(({ vector }) => vector)).toEqual([[1, 0], [0, 1]])
    expect(computed).toEqual({ vector: [3, 0] })
    expect([short.code, short.message]).toEqual([
      "embedding_unavailable",
      "embedding provider returned an invalid batch"
    ])
  })

  it("rejects a zero-dimension batch, a ragged batch, and a non-finite component", async () => {
    const empty = Embedding.make((inputs) => Effect.succeed(inputs.map(() => [])))
    const ragged = Embedding.make(() => Effect.succeed([[1, 2], [3]]))
    const infinite = Embedding.make(() => Effect.succeed([[Number.POSITIVE_INFINITY]]))
    const notANumber = Embedding.make(() => Effect.succeed([[Number.NaN]]))
    const failures = await Effect.runPromise(Effect.all([
      Effect.flip(empty.embed("a")),
      Effect.flip(ragged.embedMany(["a", "b"])),
      Effect.flip(infinite.embed("a")),
      Effect.flip(notANumber.embed("a"))
    ]))
    expect(failures.map((error) => error.message)).toEqual(
      Array.from({ length: 4 }, () => "embedding provider returned an invalid batch")
    )
  })

  it("computes a stable normalized in-process vector and returns zeros for empty text", async () => {
    const inProcess = Embedding.makeInProcess()
    const first = await Effect.runPromise(inProcess.embed("durable checkout recovery"))
    const second = await Effect.runPromise(inProcess.embed("durable checkout recovery"))
    const long = await Effect.runPromise(inProcess.embed("durable checkout recovery ".repeat(2_000)))
    const magnitude = (vector: ReadonlyArray<number>) =>
      Math.sqrt(vector.reduce((total, value) => total + value * value, 0))

    expect(first.vector).toHaveLength(64)
    expect(second.vector).toEqual(first.vector)
    expect(magnitude(first.vector)).toBeCloseTo(1)
    expect(magnitude(long.vector)).toBeCloseTo(1)
    expect(Embedding.inProcessVector("")).toEqual(Array.from({ length: 64 }, () => 0))
    expect(Embedding.inProcessVector("A")).toEqual(Embedding.inProcessVector("a"))
    expect(Embedding.inProcessVector("I")).toEqual(Embedding.inProcessVector("i"))
    expect(Embedding.inProcessModel).toBe("flows-embedding/in-process-v1")
  })

  it("preserves v1 coordinates for every three-symbol word over a mixed Unicode alphabet", () => {
    // Fixed v1 buckets at positions 0, 1 and 2 after NFKC and lowercasing.
    // Derived with integer arithmetic: |signed32((code point + position) * 16777619)| mod 64.
    const alphabet = [
      // Mathematical bold A becomes "a" only when NFKC runs before lowercasing.
      ["\u{1D400}", 51, 6, 25],
      ["b", 6, 25, 44],
      ["c", 25, 44, 63],
      ["E\u0301", 53, 34, 15],
      ["🦊", 2, 47, 28],
      ["~", 26, 45, 0],
      ["ß", 51, 32, 13]
    ] as const

    for (const a of alphabet) {
      for (const b of alphabet) {
        for (const c of alphabet) {
          const word = a[0] + b[0] + c[0]
          // Sum the three signed basis vectors, including collisions and cancellations.
          const raw = Array.from({ length: 64 }, (_, i) =>
            Number(i === a[1]) - Number(i === b[2]) + Number(i === c[3])
          )
          const norm = Math.hypot(...raw)
          expect(Embedding.inProcessVector(word), word).toEqual(raw.map((value) => value / norm))
        }
      }
    }
  })

  it("handles full cancellation and expanding characters in one in-process batch", async () => {
    const service = Embedding.makeInProcess()
    // 'b' at position 0 and 'a' at position 1 both land in bucket 6 with opposite signs.
    const result = await Effect.runPromise(service.embedMany(["ba", "ﬃ", "İ"]))
    // NFKC expands the ligature to "ffi". Lowercasing İ yields "i" plus a combining dot.
    const ffi = Array.from({ length: 64 }, (_, i) => Number(i === 18) - Number(i === 37) + Number(i === 49))
    const dottedI = Array.from({ length: 64 }, (_, i) => Number(i === 11) - Number(i === 24))
    expect(result.embeddings.map(({ vector }) => vector)).toEqual([
      Array.from({ length: 64 }, () => 0),
      ffi.map((value) => value / Math.sqrt(3)),
      dottedI.map((value) => value / Math.sqrt(2))
    ])
  })

  it("provides the in-process implementation as a layer", async () => {
    const embedded = await Effect.runPromise(
      embeddingService.pipe(
        Effect.flatMap((embedding) => embedding.embedMany(["one", "two"])),
        Effect.provide(Embedding.layerInProcess)
      )
    )
    expect(embedded.embeddings.map(({ vector }) => vector)).toEqual([
      Embedding.inProcessVector("one"),
      Embedding.inProcessVector("two")
    ])
  })
})
