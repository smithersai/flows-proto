import { Deferred, Effect, Fiber, Result } from "effect"
import { TestClock } from "effect/testing"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import { describe, expect, it } from "vitest"
import * as DurableObjectDatabase from "../src/cloudflare/DurableObjectDatabase.ts"
import * as Migrations from "../src/Migrations.ts"
import * as DurableObjectStorageFake from "../src/test/DurableObjectStorageFake.ts"

const withDatabase = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(Effect.acquireUseRelease(
    Effect.sync(DurableObjectStorageFake.make),
    (storage) => Effect.provide(program, DurableObjectDatabase.layer({ storage })),
    (storage) => Effect.sync(storage.close)
  ))

type Entry = readonly [id: number, name: string]

const combinations = (choices: ReadonlyArray<string | undefined>) =>
  choices.flatMap((zero) => choices.flatMap((two) => choices.map((thousand) => ({ zero, two, thousand }))))

const entries = ({ zero, two, thousand }: ReturnType<typeof combinations>[number]): Array<Entry> => {
  const rows: Array<Entry> = []
  if (zero) rows.push([0, `core_${zero}`])
  if (two) rows.push([2, `core_${two}`])
  if (thousand) rows.push([1000, `extra_${thousand}`])
  return rows
}

describe("migration history on Durable Object SQLite", () => {
  it("only appends new identities and rejects an incompatible batch before any body runs", () =>
    withDatabase(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* Migrations.run([])
      // All 8 histories × 27 requests, including sparse histories, an omitted
      // highest id, and local zero in both the first and second id blocks.
      const histories = combinations([undefined, "initial"]).map(entries)
      const requests = combinations([undefined, "initial", "renamed"])
      for (const history of histories) {
        for (const request of requests) {
          yield* sql`DELETE FROM flows_migrations`
          for (const [id, name] of history) {
            yield* sql`INSERT INTO flows_migrations (migration_id, name) VALUES (${id}, ${name})`
          }

          // Set difference on complete identities. To be appendable, every
          // new identity must sort strictly after every historical id.
          const pending = entries(request).filter(([id, name]) =>
            !history.some(([oldId, oldName]) => id === oldId && name === oldName)
          )
          const allowed = pending.every(([id]) => history.every(([oldId]) => oldId < id))
          const scenario = JSON.stringify({ history, request })
          const ran: Array<number> = []
          const body = (id: number) =>
            Effect.sync(() => {
              ran.push(id)
            })
          const { zero, two, thousand } = request
          const result = yield* Effect.result(Migrations.run([
            {
              namespace: "extra",
              idOffset: 1000,
              migrations: thousand ? { [`0000_${thousand}`]: body(1000) } : {}
            },
            {
              namespace: "core",
              idOffset: 0,
              migrations: {
                ...(two ? { [`0002_${two}`]: body(2) } : {}),
                ...(zero ? { [`0000_${zero}`]: body(0) } : {})
              }
            }
          ]))

          if (allowed) {
            expect(Result.getOrUndefined(result), scenario).toEqual(pending)
          } else {
            expect(result, scenario).toMatchObject({ failure: { _tag: "MigrationError", kind: "BadState" } })
          }
          const appended = allowed ? pending : []
          expect(ran, scenario).toEqual(appended.map(([id]) => id))
          const rows = yield* sql`SELECT migration_id, name FROM flows_migrations ORDER BY migration_id`.values
          expect(rows, scenario).toEqual([...history, ...appended])
        }
      }
    })))

  it("forgets a rolled-back id zero when a peer applies it during retry backoff", () =>
    withDatabase(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const conflicted = yield* Deferred.make<void>()
        const zero: Migrations.MigrationSet = {
          namespace: "core",
          idOffset: 0,
          migrations: { "0000_initial": Effect.asVoid(sql`CREATE TABLE items (id INTEGER PRIMARY KEY)`) }
        }
        let attempts = 0
        const full: Migrations.MigrationSet = {
          ...zero,
          migrations: {
            ...zero.migrations,
            "0001_seed": Effect.gen(function*() {
              attempts += 1
              yield* sql`INSERT INTO items VALUES (${attempts})`
              if (attempts === 1) {
                yield* Deferred.succeed(conflicted, undefined)
                return yield* Effect.fail({ code: "SQLITE_BUSY" })
              }
            })
          }
        }

        const original = yield* Migrations.run([full]).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(conflicted)
        // The client serializes the peer behind rollback. The clock keeps the
        // original caller from retrying until the peer has committed id zero.
        const peer = yield* Migrations.run([zero])
        yield* TestClock.adjust("1 second")
        const retried = yield* Fiber.join(original)

        expect(peer).toEqual([[0, "core_initial"]])
        expect(retried).toEqual([[1, "core_seed"]])
        expect(attempts).toBe(2)
        expect(yield* sql`SELECT id FROM items`).toEqual([{ id: 2 }])
        expect(yield* sql`SELECT migration_id, name FROM flows_migrations ORDER BY migration_id`.values)
          .toEqual([...peer, ...retried])
      }).pipe(Effect.provide(TestClock.layer()))
    ))
})
