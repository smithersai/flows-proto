import { afterAll, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { main } from "../src/06-time-travel-rewind.ts"

const directory = mkdtempSync(join(tmpdir(), "flows-examples-"))

afterAll(() => rmSync(directory, { recursive: true, force: true }))

it.effect("re-derives state at a frame and rewinds the journal suffix", () =>
  Effect.gen(function*() {
    const filename = join(directory, "ledger.sqlite")
    const summary = yield* main(filename)
    // Folded from an ORDINARY engine journal: nothing in the example writes
    // `meta.lineageId`, the engine does.
    expect(summary.derivedAttempts).toBeGreaterThan(0)
    const seqs = Array.from({ length: summary.totalEntries }, (_, index) => index)
    const retained = Math.floor(summary.totalEntries / 2) + 1
    const suffix = seqs.slice(retained)
    expect(suffix.length).toBeGreaterThan(0)
    expect(summary.remainingSeqs).toEqual(seqs.slice(0, retained))
    expect(summary.archivedCount).toBe(suffix.length)
    // Reopen after the engine scope closes to verify the committed suffix.
    const db = new DatabaseSync(filename, { readOnly: true })
    try {
      const archived = db.prepare("SELECT seq FROM flows_time_travel_archive WHERE run_id = ? ORDER BY seq")
      expect(archived.all("ledger-1").map((row) => row.seq)).toEqual(suffix)
    } finally {
      db.close()
    }
    expect(summary.auditStatus).toBe("completed")
  }))
