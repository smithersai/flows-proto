import type { AppCard } from "@smthrs/create-app/ui"
import * as Effect from "effect/Effect"
import { expect, it, vi } from "vitest"
import { makeCollecting } from "../ui.ts"

// The module also registers the agent tools at import time. Keep this test
// local to the collecting sink and the real Effect runtime.
vi.mock("@smthrs/core/Flow", () => ({ make: vi.fn() }))
vi.mock("@smthrs/harness/FlowBinding", () => ({ make: vi.fn(), provide: vi.fn(), source: vi.fn() }))

type Step = { op: "emit" | "update"; card: AppCard }

function* histories(steps: Step[] = []): Generator<Step[]> {
  if (steps.length > 0) yield steps
  if (steps.length === 5) return
  for (const op of ["emit", "update"] as const) {
    for (const id of ["a", "b"]) {
      const card: AppCard = { kind: "html", id, html: String(steps.length) }
      yield* histories([...steps, { op, card }])
    }
  }
}

// Read the history as a whole. Every id owns one slot at first appearance,
// containing its last update if any. Subsequent emits each own a separate
// slot in chronological order and never change.
function model(steps: Step[]): AppCard[] {
  const updates = new Map<string, AppCard>()
  for (const { op, card } of steps) {
    if (op === "update") updates.set(card.id, card)
  }
  const seen = new Set<string>()
  return steps.flatMap(({ op, card }) => {
    if (seen.has(card.id)) return op === "emit" ? [card] : []
    seen.add(card.id)
    return [updates.get(card.id) ?? card]
  })
}

it("preserves card order and updates the first matching slot for all histories through length five", () => {
  for (const steps of histories()) {
    const cards: AppCard[] = []
    const sink = makeCollecting(cards)
    for (const { op, card } of steps) Effect.runSync(sink[op]({ ...card }))
    const label = steps.map(({ op, card }) => `${op} ${card.id}`).join(", ")
    expect(cards, label).toStrictEqual(model(steps))
  }
})

it("applies deferred operations in execution order and replaces the entire card", () => {
  const cards: AppCard[] = []
  const sink = makeCollecting(cards)
  const replacement: AppCard = { kind: "html", id: "a", html: "new" }
  const update = sink.update({ ...replacement })
  const emit = sink.emit({
    kind: "pane",
    id: "a",
    name: "message",
    props: { heading: "old", body: "text" },
    fullscreen: false,
    title: "old"
  })
  expect(cards).toStrictEqual([])
  Effect.runSync(emit)
  expect(cards[0].kind).toBe("pane")
  Effect.runSync(update)
  expect(cards).toStrictEqual([replacement])
})

it("keeps turns with the same card id isolated when replaying an update", () => {
  const prior: AppCard = { kind: "html", id: "card-0-0", html: "prior turn" }
  const next: AppCard = { kind: "html", id: prior.id, html: "next turn" }
  const first: AppCard[] = [{ ...prior }]
  const second: AppCard[] = []
  const firstSink = makeCollecting(first)
  const secondSink = makeCollecting(second)
  const replay = secondSink.update({ ...next })
  Effect.runSync(replay)
  Effect.runSync(secondSink.update({ ...next, html: "intermediate" }))
  expect(second).toStrictEqual([{ ...next, html: "intermediate" }])
  Effect.runSync(firstSink.update({ ...prior, html: "revised" }))
  Effect.runSync(replay)
  expect(first).toStrictEqual([{ ...prior, html: "revised" }])
  expect(second).toStrictEqual([next])
})
