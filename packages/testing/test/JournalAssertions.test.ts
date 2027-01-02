import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import { assertNoDivergence, firstDivergence } from "../src/Divergence.ts"
import type { JournalEntryLike } from "../src/EngineSubject.ts"
import { expectJournal } from "../src/JournalAssertions.ts"
import { ExactlyOnceUnsupportedError, FixtureDivergenceError, JournalAssertionError } from "../src/TestingError.ts"

const entries: ReadonlyArray<JournalEntryLike> = [
  { index: 0, stepKey: "read", kind: "step", outcome: "completed", value: { idempotencyKey: "read-1" } },
  { index: 1, stepKey: "review", kind: "effect", outcome: "completed", value: { idempotencyKey: "review-1" } },
  { index: 2, stepKey: "publish", kind: "effect", outcome: "aborted", value: { idempotencyKey: "publish-1" } }
]

const exit = <E>(effect: Effect.Effect<void, E>) => Effect.runPromiseExit(effect)

describe("JournalAssertions", () => {
  const failureOf = (assertion: Effect.Effect<void, JournalAssertionError>) =>
    Effect.runPromise(Effect.match(assertion, {
      onFailure: (error) => error,
      onSuccess: () => undefined
    }))

  it("recognizes exactly the subsequences of every binary journal through length five", async () => {
    const words = (length: number): Array<string> =>
      length === 0 ? [""] : words(length - 1).flatMap((word) => [word + "a", word + "b"])
    const domain = [0, 1, 2, 3, 4, 5].flatMap(words)
    expect(new Set(domain).size).toBe(63)

    for (const history of domain) {
      const keys = [...history]
      const journal = expectJournal(
        keys.map((stepKey, index) => ({ index, stepKey, kind: "step", outcome: "completed" }))
      )
      // Enumerate every subset of positions, preserving order and multiplicity.
      const subsequences = new Set<string>()
      for (let mask = 0; mask < 2 ** keys.length; mask++) {
        subsequences.add(keys.filter((_, index) => (mask & (1 << index)) !== 0).join(""))
      }
      for (const query of domain) {
        const result = await failureOf(journal.executedInOrder([...query]))
        const check = expect(result, `history="${history}", query="${query}"`)
        if (subsequences.has(query)) check.toBeUndefined()
        else check.toMatchObject({ code: "execution_order_mismatch", expected: [...query], actual: keys })
      }
    }
  })

  it("checks every retry's idempotency key within the inclusive journal index boundary", async () => {
    const attempt = (index: number, value: unknown): JournalEntryLike => ({
      index,
      stepKey: "send",
      kind: "effect",
      outcome: "failed",
      value
    })
    const history = [
      attempt(4, { idempotencyKey: "original" }),
      { ...attempt(7, null), stepKey: "other" },
      attempt(10, { idempotencyKey: "changed" }),
      attempt(13, null)
    ]
    const journal = expectJournal(history)
    const through = (index: number) => expectJournal(journal.prefix(index)).effect("send")
    await Effect.runPromise(through(3).journaledAtMostOnce())
    const absent = await failureOf(through(3).idempotencyKey("original"))
    expect(absent).toMatchObject({ code: "missing_idempotency_key", expected: "original" })
    const unkeyed = await failureOf(journal.effect("other").idempotencyKey("original"))
    expect(unkeyed).toMatchObject({ code: "idempotency_key_mismatch", expected: "original" })
    expect(unkeyed?.actual).toBeUndefined()
    await Effect.runPromise(through(9).idempotencyKey("original"))
    const duplicate = await failureOf(through(10).journaledAtMostOnce())
    expect(duplicate).toMatchObject({ code: "effect_journaled_more_than_once", expected: 1, actual: 2 })
    const mismatch = await failureOf(through(13).idempotencyKey("original"))
    expect(mismatch).toMatchObject({ code: "idempotency_key_mismatch", expected: "original", actual: "changed" })
  })

  it("accepts every supported assertion", async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const journal = expectJournal(entries)
        yield* journal.executed("read")
        yield* journal.executedInOrder(["read", "publish"])
        yield* journal.terminal("aborted")
        yield* journal.effect("review").atLeastOnce()
        yield* journal.effect("review").journaledAtMostOnce()
        yield* journal.effect("review").idempotencyKey("review-1")
      })
    )
    expect(expectJournal(entries).prefix(1)).toEqual(entries.slice(0, 2))
  })

  it("fails unsupported journal assertions", async () => {
    const journal = expectJournal(entries)
    const missing = await Effect.runPromise(journal.executed("missing").pipe(Effect.flip))
    expect(missing).toBeInstanceOf(JournalAssertionError)
    expect(missing.code).toBe("step_not_executed")
    expect((await exit(journal.executedInOrder(["review", "read"])))._tag).toBe("Failure")
    expect((await exit(journal.terminal("completed")))._tag).toBe("Failure")
    expect((await exit(journal.effect("missing").atLeastOnce()))._tag).toBe("Failure")
    expect((await exit(journal.effect("review").idempotencyKey("wrong")))._tag).toBe("Failure")
    expect((await exit(journal.effect("review").journaledAtMostOnce()))._tag).toBe("Success")
    expect((await exit(expectJournal([...entries, entries[1]!]).effect("review").journaledAtMostOnce()))._tag).toBe(
      "Failure"
    )
  })

  it("refuses exactly-once claims", async () => {
    const result = await exit(expectJournal(entries).effect("review").exactlyOnce())
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.cause.reasons).toEqual([
        expect.objectContaining({ error: expect.any(ExactlyOnceUnsupportedError) })
      ])
    }
  })
})

describe("Divergence", () => {
  it("attributes a truncated replay to the first unpaired entry's recorded index in either direction", async () => {
    const history = entries.map((entry) => ({ ...entry, index: 10 + entry.index * 5 }))
    const prefix = expectJournal(history).prefix(14)
    for (const [expected, actual] of [[history, prefix], [prefix, history]] as const) {
      const error = await Effect.runPromise(Effect.flip(assertNoDivergence(expected, actual)))
      expect(error).toBeInstanceOf(FixtureDivergenceError)
      expect(error).toMatchObject({ code: "fixture_divergence", index: 15, field: "entry" })
      expect(error.expected).toBe(expected[1])
      expect(error.actual).toBe(actual[1])
    }
  })

  it("distinguishes which failure a cyclic cause points back to", () => {
    const failed = (target: "inner" | "outer"): JournalEntryLike => {
      const inner = new Error("retry", { cause: undefined })
      const outer = new Error("send", { cause: inner })
      inner.cause = target === "outer" ? outer : inner
      return { ...entries[1]!, outcome: "failed", value: outer }
    }
    const expected = failed("outer")
    const actual = failed("inner")
    expect(Option.isNone(firstDivergence([expected], [failed("outer")]))).toBe(true)
    const difference = Option.getOrThrow(firstDivergence([expected], [actual]))
    expect(difference.field).toBe("value")
    expect(difference.expected).toBe(expected.value)
    expect(difference.actual).toBe(actual.value)
  })

  it.each([NaN, Infinity, -Infinity])("distinguishes nested %s from null and its string form", (value) => {
    const journal = (n: unknown) => [{ ...entries[0]!, value: { samples: [n] } }]
    expect(Option.isNone(firstDivergence(journal(value), journal(value)))).toBe(true)
    for (const other of [null, String(value), value === Infinity ? -Infinity : Infinity]) {
      expect(Option.getOrThrow(firstDivergence(journal(value), journal(other)))).toMatchObject({
        index: 0,
        field: "value",
        expected: { samples: [value] },
        actual: { samples: [other] }
      })
    }
  })

  it("compares failure details and non-JSON values without conflating strings", () => {
    const journal = (value: unknown) => [{ ...entries[0]!, outcome: "failed" as const, value }]
    for (
      const [left, right] of [
        [new Error("a"), new Error("b")],
        [new Error("same"), new TypeError("same")],
        [new Date(1), new Date(2)],
        [new Map([["key", 1]]), new Map([["key", 2]])],
        [new Set([1]), new Set([2])],
        [1n, 2n],
        [1n, "1n"]
      ]
    ) {
      expect(Option.getOrThrow(firstDivergence(journal(left), journal(right))).field).toBe("value")
    }
    expect(firstDivergence(journal(new Error("a")), journal(new Error("a")))).toEqual(Option.none())
  })

  it("attributes an outcome difference", () => {
    const actual = [...entries.slice(0, 2), { ...entries[2]!, outcome: "failed" as const }]
    expect(Option.getOrThrow(firstDivergence(entries, actual))).toEqual({
      index: 2,
      field: "outcome",
      expected: "aborted",
      actual: "failed"
    })
  })

  it("attributes a canonical value difference", () => {
    const actual = [
      { ...entries[0]!, value: { idempotencyKey: "read-2", nested: { b: 2, a: 1 } } },
      ...entries.slice(1)
    ]
    expect(Option.getOrThrow(firstDivergence(entries, actual))).toEqual({
      index: 0,
      field: "value",
      expected: { idempotencyKey: "read-1" },
      actual: { idempotencyKey: "read-2", nested: { b: 2, a: 1 } }
    })
  })

  it("treats equal value objects with different key insertion order as equal", () => {
    const expected = [{ ...entries[0]!, value: { outer: { a: 1, b: 2 }, idempotencyKey: "read-1" } }]
    const actual = [{ ...entries[0]!, value: { idempotencyKey: "read-1", outer: { b: 2, a: 1 } } }]
    expect(firstDivergence(expected, actual)).toEqual(Option.none())
    const changed = [{ ...actual[0]!, value: { ...actual[0]!.value, outer: { b: 3, a: 1 } } }]
    expect(Option.getOrThrow(firstDivergence(expected, changed)).field).toBe("value")
  })

  it("returns none for equal journals and fails assertions with the typed divergence", async () => {
    expect(firstDivergence(entries, [...entries])).toEqual(Option.none())
    const result = await exit(assertNoDivergence(entries, [{ ...entries[0]!, kind: "other" }, ...entries.slice(1)]))
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.cause.reasons).toEqual([
        expect.objectContaining({ error: expect.any(FixtureDivergenceError) })
      ])
    }
  })
})
