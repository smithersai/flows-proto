import { Cause, Effect, Exit, Result } from "effect"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import * as SqlError from "effect/unstable/sql/SqlError"
import { describe, expect, it } from "vitest"
import * as DurableObjectDatabase from "../src/cloudflare/DurableObjectDatabase.ts"
import * as DurableWriter from "../src/DurableWriter.ts"
import * as DurableObjectStorageFake from "../src/test/DurableObjectStorageFake.ts"

const withDatabase = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(Effect.acquireUseRelease(
    Effect.sync(DurableObjectStorageFake.make),
    (storage) => Effect.provide(program, DurableObjectDatabase.layer({ storage })),
    (storage) => Effect.sync(storage.close)
  ))

const outcomes = ["commit", "failure", "defect", "constraint", "self-interrupt"] as const
type Outcome = typeof outcomes[number]

const subtrees = outcomes.flatMap((left) =>
  outcomes.flatMap((leaf) => outcomes.map((right) => ({ left, leaf, right })))
)

// A row survives a closed subtree iff every scope on its path succeeded.
const surviving = (id: number, ...path: Array<Outcome>) => path.every((outcome) => outcome === "commit") ? [id] : []

const checkExit = (exit: Exit.Exit<number, unknown>, outcome: Outcome, id: number, scenario: string) => {
  if (Exit.isSuccess(exit)) {
    expect([outcome, exit.value], scenario).toEqual(["commit", id])
    return
  }
  const error = Result.getOrUndefined(Cause.findError(exit.cause))
  const defect = Result.getOrUndefined(Cause.findDefect(exit.cause))
  switch (outcome) {
    case "constraint":
      expect(error, scenario).toBeInstanceOf(DurableWriter.DatabaseError)
      expect(error, scenario).toMatchObject({ code: "constraint" })
      break
    case "failure":
      expect(error, scenario).toBe(id)
      break
    case "defect":
      expect(defect, scenario).toBe(id)
      break
    case "self-interrupt":
      expect(Cause.hasInterruptsOnly(exit.cause), scenario).toBe(true)
      break
    case "commit":
      throw new Error(`Unexpected rollback of ${id} in ${scenario}`, { cause: exit.cause })
  }
}

describe("DurableWriter savepoint isolation", () => {
  it.each(outcomes)(
    "preserves exactly the successful subtrees with outer outcome %s",
    (root) =>
      withDatabase(Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const writer = DurableWriter.make(sql)
        yield* sql`CREATE TABLE marks (id INTEGER PRIMARY KEY)`
        yield* sql`INSERT INTO marks VALUES (0)`
        const read = sql<{ id: number }>`SELECT id FROM marks ORDER BY id`.pipe(
          Effect.map((rows) => rows.map((row) => row.id))
        )

        // 5^4 outcomes. Observing each exit lets the parent continue to the
        // next sibling even after a child failed, then choose its own exit.
        for (const { left, leaf, right } of subtrees) {
          const scenario = JSON.stringify({ root, left, leaf, right })
          const trace: Array<{ id: number; exit: Exit.Exit<number, unknown>; rows: Array<number> }> = []
          const scope = (id: number, outcome: Outcome, children: Effect.Effect<void, unknown> = Effect.void) =>
            Effect.gen(function*() {
              const exit = yield* Effect.exit(writer.write(Effect.gen(function*() {
                yield* sql`INSERT INTO marks VALUES (${id})`
                yield* children
                if (outcome === "failure") return yield* Effect.fail(id)
                if (outcome === "defect") return yield* Effect.die(id)
                if (outcome === "self-interrupt") return yield* Effect.interrupt
                if (outcome === "constraint") yield* sql`INSERT INTO marks VALUES (0)`
                return id
              })))
              trace.push({ id, exit, rows: yield* read })
            })

          yield* scope(
            1,
            root,
            Effect.gen(function*() {
              yield* scope(2, left, scope(3, leaf))
              yield* scope(4, right)
            })
          )

          // Check inside the still-open ancestors too, even if the root will roll back.
          const leftRows = [...surviving(2, left), ...surviving(3, left, leaf)]
          const children = [...leftRows, ...surviving(4, right)]
          expect(trace.map(({ id, rows }) => [id, rows]), scenario).toEqual([
            [3, [0, 1, 2, ...surviving(3, leaf)]],
            [2, [0, 1, ...leftRows]],
            [4, [0, 1, ...children]],
            [1, root === "commit" ? [0, 1, ...children] : [0]]
          ])
          const expected = [root, left, leaf, right]
          for (const { id, exit } of trace) checkExit(exit, expected[id - 1]!, id, scenario)
          yield* sql`DELETE FROM marks WHERE id <> 0`
        }
      }))
  )

  it.each([1, 2])(
    "rolls back all siblings before a wrapped conflict can replay (budget %i)",
    (maxAttempts) =>
      withDatabase(Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const writer = DurableWriter.make(sql, { maxAttempts, baseDelayMs: 1, maxDelayMs: 1 })
        yield* sql`CREATE TABLE stages (attempt INTEGER, stage TEXT)`
        let outerAttempts = 0
        const secondSiblingAttempts: Array<number> = []
        const busy = new SqlError.SqlError({
          reason: SqlError.classifySqliteError({ code: "SQLITE_BUSY_SNAPSHOT" })
        })
        const result = yield* Effect.result(writer.write(Effect.gen(function*() {
          const attempt = ++outerAttempts
          yield* sql`INSERT INTO stages VALUES (${attempt}, 'outer')`
          yield* writer.write(sql`INSERT INTO stages VALUES (${attempt}, 'first')`)
          yield* writer.write(Effect.gen(function*() {
            secondSiblingAttempts.push(attempt)
            yield* sql`INSERT INTO stages VALUES (${attempt}, 'second')`
            if (attempt === 1) return yield* Effect.fail(busy)
          })).pipe(Effect.mapError((cause) => ({ _tag: "StoreError", cause })))
          return attempt
        })))

        const rows = yield* sql`SELECT attempt, stage FROM stages ORDER BY rowid`
        expect(outerAttempts).toBe(maxAttempts)
        if (maxAttempts === 1) {
          expect(secondSiblingAttempts).toEqual([1])
          expect(result).toMatchObject({ failure: { _tag: "StoreError", cause: { code: "busy" } } })
          expect(rows).toEqual([])
        } else {
          expect(secondSiblingAttempts).toEqual([1, 2])
          expect(Result.getOrUndefined(result)).toBe(2)
          expect(rows).toEqual([
            { attempt: 2, stage: "outer" },
            { attempt: 2, stage: "first" },
            { attempt: 2, stage: "second" }
          ])
        }
      }))
  )
})
