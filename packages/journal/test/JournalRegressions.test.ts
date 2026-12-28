import { describe, expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Journal from "../src/Journal.ts"
import * as JournalEvent from "../src/JournalEvent.ts"
import * as Migrations from "../src/Migrations.ts"
import * as Redaction from "../src/Redaction.ts"
import * as SqlJournal from "../src/SqlJournal.ts"
import * as TestJournal from "../src/test/TestJournal.ts"

const runId = JournalEvent.RunId.make("run")

const input = (sourceId: string, payload: unknown = {}) =>
  new JournalEvent.Input({
    runId,
    sourceId: JournalEvent.SourceId.make(sourceId),
    eventType: "test",
    payload
  })

describe("transact admission", () => {
  for (const channel of ["emitDurableUnfenced", "emitLossy"] as const) {
    it.live(`does not deadlock with a concurrent ${channel}`, () =>
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const emit: Journal.Service["emitLossy"] = journal[channel]
        const opened = yield* Deferred.make<void>()
        const transaction = journal.transact(Effect.gen(function*() {
          yield* Deferred.succeed(opened, undefined)
          // Let the contender reach the connection this transaction holds.
          yield* Effect.sleep("50 millis")
          return yield* journal.emitDurableUnfenced(input("a"))
        }))
        const contender = Deferred.await(opened).pipe(Effect.andThen(emit(input("b"))))

        const receipts = yield* Effect.all([transaction, contender], { concurrency: "unbounded" }).pipe(
          Effect.timeout("5 seconds")
        )

        expect(receipts.map((receipt) => receipt._tag)).toEqual(["Accepted", "Accepted"])
        expect(receipts.map((receipt) => receipt.seq).sort()).toEqual([0, 1])
      }).pipe(Effect.provide(TestJournal.layer())))
  }
})

describe("automatic compaction", () => {
  it.effect("counts a transactional batch once", () => {
    let captures = 0
    const layer = SqlJournal.layer({
      capacity: 16,
      overflow: "reject",
      compaction: {
        entryThreshold: 5,
        capture: () =>
          Effect.sync(() => {
            captures += 1
            return {}
          })
      }
    }).pipe(Layer.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer)))

    return Effect.gen(function*() {
      const journal = yield* Journal.Journal
      yield* journal.transact(Effect.gen(function*() {
        yield* journal.emitDurableUnfenced(input("a"))
        yield* journal.emitDurableUnfenced(input("a"))
        yield* journal.emitDurableUnfenced(input("a"))
      }))
      expect(captures).toBe(0)
      expect((yield* journal.entries({ runId, limit: 10 })).entries).toHaveLength(3)

      yield* journal.emitDurableUnfenced(input("a"))
      expect(captures).toBe(0)
      yield* journal.emitDurableUnfenced(input("a"))
      expect(captures).toBe(1)
    }).pipe(Effect.provide(layer))
  })
})

describe("redaction of serializable objects", () => {
  it.effect("persists dates and URLs as JSON.stringify writes them", () =>
    Effect.gen(function*() {
      const journal = yield* Journal.Journal
      yield* journal.emitDurableUnfenced(input("a", { at: new Date(0), url: new URL("https://example.com") }))
      const page = yield* journal.entries({ runId, limit: 1 })
      expect(page.entries[0]?.payload).toEqual({ at: "1970-01-01T00:00:00.000Z", url: "https://example.com/" })
    }).pipe(Effect.provide(TestJournal.layer())))

  it.effect("reports a throwing toJSON as an invalid event", () =>
    Effect.gen(function*() {
      const journal = yield* Journal.Journal
      const payload = {
        toJSON: () => {
          throw new Error("not serializable")
        }
      }
      const failure = yield* Effect.flip(journal.emitDurableUnfenced(input("a", payload)))
      expect(failure.code).toBe("invalid_event")
    }).pipe(Effect.provide(TestJournal.layer())))

  it("redacts what toJSON returns", () => {
    const value = { toJSON: () => ({ note: "token=abc", password: "hidden" }) }
    expect(Redaction.redact([value])).toEqual([{ note: "token=[REDACTED]", password: "[REDACTED]" }])
    const self = {
      note: "token=abc",
      toJSON() {
        return this
      }
    }
    expect(Redaction.redact(self)).toEqual({ note: "token=[REDACTED]" })
  })
})

describe("custom redaction rules", () => {
  it("replaces the whole match when replace is omitted", () => {
    const redact = (pattern: RegExp, text: string) => Redaction.redact(text, { rules: [{ id: "custom", pattern }] })
    expect(redact(/ticket-\d+/g, "see ticket-123")).toBe("see [REDACTED]")
    expect(redact(/ticket=\d+/g, "see ticket=123")).toBe("see [REDACTED]")
    expect(Redaction.redact("API_KEY=abc token=def")).toBe("API_KEY=[REDACTED] token=[REDACTED]")
  })
})
