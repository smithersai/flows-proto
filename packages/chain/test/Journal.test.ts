import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type * as Event from "../src/Event.ts"
import * as Journal from "../src/Journal.ts"

const started: Event.Event = { _tag: "ChainStarted", envelope: null, goal: "g" }
const ended: Event.Event = { _tag: "LinkEnded", link: 0, outcome: { _tag: "Done", value: null } }

const writers = ["1.0", "1.1", "1.2", "1.3"].map((chain): Event.Event => ({
  _tag: "ChainStarted",
  chain,
  envelope: null,
  goal: "child"
}))

// Fill slots in order by finding the earliest remaining claimant for each.
// A claim made before the previous slot was filled cannot win retroactively.
const expectedHistory = (seed: ReadonlyArray<Event.Event>, positions: ReadonlyArray<number>) => {
  const winners = new Set<number>()
  let from = 0
  for (let slot = seed.length; slot < seed.length + positions.length; slot++) {
    const winner = positions.indexOf(slot, from)
    if (winner === -1) break
    winners.add(winner)
    from = winner + 1
  }
  return writers.map((_, i) => ({
    result: winners.has(i) ? "appended" : "journal_conflict",
    snapshot: [...seed, ...writers.filter((_, j) => j <= i && winners.has(j))]
  }))
}

const withJournal = <A, E>(
  layer: ReturnType<typeof Journal.layerMemory>,
  use: (journal: Journal.Service) => Effect.Effect<A, E>
): Promise<A> =>
  Effect.runPromise(
    Effect.flatMap(Journal.Journal, use).pipe(Effect.provide(layer)) as Effect.Effect<A, never, never>
  )

const expectConflict = (append: Effect.Effect<void, Journal.JournalError>, position: number) =>
  Effect.match(append, {
    onFailure: (error) => {
      expect(error.code, `position ${position}`).toBe("journal_conflict")
      return error.message
    },
    onSuccess: () => expect.fail(`unexpectedly appended at position ${position}`)
  })

describe("Journal", () => {
  it("matches the slot model after every append and preserves all earlier reads", async () => {
    // Every four-claim trace over positions 0..4, from both an empty and a started journal.
    let traces: Array<Array<number>> = [[]]
    for (let i = 0; i < writers.length; i++) {
      traces = traces.flatMap((prefix) => [0, 1, 2, 3, 4].map((position) => [...prefix, position]))
    }
    for (const seed of [[], [started]]) {
      for (const positions of traces) {
        const expected = expectedHistory(seed, positions)
        const actual = await withJournal(
          Journal.layerMemory(seed),
          (journal) =>
            Effect.forEach(writers, (event, i) =>
              Effect.gen(function*() {
                const result = yield* Effect.match(journal.append(event, positions[i]!), {
                  onFailure: (error) => error.code,
                  onSuccess: () => "appended"
                })
                return { result, snapshot: yield* journal.read }
              }))
        )
        expect(actual, `seed length ${seed.length}, claims ${positions}`).toEqual(expected)
      }
    }
  })

  it("checks a deferred append's position on every execution, including after a conflict", async () => {
    const { early, events, late } = await withJournal(Journal.layerMemory(), (journal) =>
      Effect.gen(function*() {
        const finish = journal.append(ended, 1)
        const early = yield* expectConflict(finish, 1)
        yield* journal.append(started, 0)
        yield* finish
        const late = yield* expectConflict(finish, 1)
        return { early, events: yield* journal.read, late }
      }))
    expect(early).toContain("expected journal position 1, found 0")
    expect(late).toContain("expected journal position 1, found 2")
    expect(events).toEqual([started, ended])
  })

  it("rejects invalid positions without rounding or wrapping them into the next slot", async () => {
    const invalid = [-1, 0.5, 1.5, 2 ** 32 + 1, NaN, Infinity, -Infinity]
    const events = await withJournal(Journal.layerMemory([started]), (journal) =>
      Effect.gen(function*() {
        for (const position of invalid) {
          yield* expectConflict(journal.append(ended, position), position)
        }
        yield* journal.append(ended, 1)
        return yield* journal.read
      }))
    expect(events).toEqual([started, ended])
  })

  it("lets a stale writer retry after a competing append and resume independently from the same prefix", async () => {
    const child: Event.Event = { _tag: "ChainStarted", chain: "1.0", envelope: null, goal: "child" }
    const drain: Event.Event = { _tag: "SteeringDrained", link: 1, ordinal: 0, messages: ["pause"] }
    const { live, prefix } = await withJournal(Journal.layerMemory([started]), (journal) =>
      Effect.gen(function*() {
        const position = (yield* journal.read).length
        yield* journal.append(child, position)
        yield* expectConflict(journal.append(drain, position), position)
        const prefix = yield* journal.read
        yield* journal.append(drain, prefix.length)
        return { live: yield* journal.read, prefix }
      }))

    expect(prefix).toEqual([started, child])
    const end: Event.Event = { _tag: "LinkEnded", chain: "1.0", link: 0, outcome: { _tag: "Done", value: 42 } }
    const resumed = await withJournal(Journal.layerMemory(prefix), (journal) =>
      Effect.gen(function*() {
        yield* journal.append(end, prefix.length)
        return yield* journal.read
      }))
    expect(resumed).toEqual([started, child, end])
    expect(live).toEqual([started, child, drain])
    expect(prefix).toEqual([started, child])
  })

  it("isolates the journal from later edits to its seed array", async () => {
    const seed: Array<Event.Event> = [started]
    const layer = Journal.layerMemory(seed)
    seed.push({ _tag: "LinkEnded", link: 0, outcome: { _tag: "Done", value: null } })
    const events = await withJournal(layer, (journal) => {
      seed.shift()
      return journal.read
    })
    expect(events).toEqual([started])
  })

  it("appends and reads in order", async () => {
    const events = await withJournal(Journal.layerMemory(), (journal) =>
      Effect.gen(function*() {
        yield* journal.append(started, 0)
        yield* journal.append({ _tag: "LinkEnded", link: 0, outcome: { _tag: "Done", value: null } }, 1)
        return yield* journal.read
      }))
    expect(events.map((event) => event._tag)).toEqual(["ChainStarted", "LinkEnded"])
  })

  it("seeds from prior events", async () => {
    const events = await withJournal(Journal.layerMemory([started]), (journal) => journal.read)
    expect(events).toEqual([started])
  })

  it("defaults to an empty journal", async () => {
    const events = await withJournal(Journal.layerMemory(), (journal) => journal.read)
    expect(events).toEqual([])
  })

  it("fails as noop with a typed error", async () => {
    const noop = Journal.makeNoop()
    const appendError = await Effect.runPromise(Effect.flip(noop.append(started, 0)))
    expect(appendError.code).toBe("journal_unavailable")
    const readError = await Effect.runPromise(Effect.flip(noop.read))
    expect(readError.message).toBe("read is unavailable")
  })

  it("accepts noop overrides", async () => {
    const noop = Journal.makeNoop({ read: Effect.succeed([started]) })
    const events = await Effect.runPromise(noop.read)
    expect(events).toEqual([started])
  })

  it("rejects an append at a stale expected position", async () => {
    const error = await withJournal(
      Journal.layerMemory([started]),
      (journal) =>
        Effect.flip(journal.append({ _tag: "LinkEnded", link: 0, outcome: { _tag: "Done", value: null } }, 0))
    )

    expect(error.code).toBe("journal_conflict")
    expect(error.message).toContain("expected journal position 0, found 1")
  })

  it("provides the noop layer", async () => {
    const error = await Effect.runPromise(
      Effect.flip(Effect.flatMap(Journal.Journal, (journal) => journal.read)).pipe(
        Effect.provide(Journal.layerNoop())
      ) as Effect.Effect<Journal.JournalError, never, never>
    )
    expect(error.code).toBe("journal_unavailable")
  })
})
