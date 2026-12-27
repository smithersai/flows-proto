import { describe, expect, it } from "vitest"
import * as Event from "../src/Event.ts"
import * as Outcome from "../src/Outcome.ts"
import * as Script from "../src/Script.ts"

const script = Script.make("return done(null)")

const settledCall = (link: number, ordinal: number, name: string): Event.Event => ({
  _tag: "CallSettled",
  key: { entryDigest: "e", link, ordinal, scriptDigest: "s" },
  link,
  name,
  payload: null,
  result: null
})

const rejection = (link: number, ordinal: number, message = "nope"): Event.Event => ({
  _tag: "GateRejected",
  link,
  observation: { kind: "catalog", message },
  ordinal
})

describe("Event", () => {
  it("reports whether the chain started", () => {
    expect(Event.started([])).toBe(false)
    expect(Event.started([{ _tag: "ChainStarted", envelope: null, goal: "g" }])).toBe(true)
  })

  it("counts ended links to name the current one", () => {
    expect(Event.linkCount([])).toBe(0)
    expect(Event.linkCount([
      { _tag: "LinkEnded", link: 0, outcome: Outcome.to(script) },
      { _tag: "LinkEnded", link: 1, outcome: Outcome.done(null) }
    ])).toBe(2)
  })

  it("finds the script authored for a link", () => {
    const events: ReadonlyArray<Event.Event> = [{ _tag: "LinkAuthored", link: 1, script }]
    expect(Event.authored(events, 1)).toEqual(script)
    expect(Event.authored(events, 2)).toBeUndefined()
  })

  it("folds settled calls and rejections by ordinal, per link", () => {
    const events: ReadonlyArray<Event.Event> = [
      settledCall(1, 0, "grep"),
      settledCall(2, 0, "edit"),
      rejection(1, 1),
      rejection(2, 0)
    ]
    const settled = Event.settled(events, 1)
    expect(settled.size).toBe(1)
    expect(settled.get(0)?.name).toBe("grep")
    const rejected = Event.rejected(events, 1)
    expect(rejected.size).toBe(1)
    expect(rejected.get(1)?.observation.kind).toBe("catalog")
  })

  it("indexes the last rejection per ordinal and retains the observation history", () => {
    const events = [rejection(1, 0, "first"), rejection(1, 0, "second")]
    const rejected = Event.rejected(events, 1)
    expect(rejected.size).toBe(1)
    expect(rejected.get(0)?.observation.message).toBe("second")
    expect(Event.observations(events, 1)).toEqual([
      { kind: "catalog", message: "first" },
      { kind: "catalog", message: "second" }
    ])
  })

  it("collects a link's observations in journal order", () => {
    const events: ReadonlyArray<Event.Event> = [rejection(1, 0, "first"), rejection(2, 0), rejection(1, 1, "second")]
    expect(Event.observations(events, 1)).toEqual([
      { kind: "catalog", message: "first" },
      { kind: "catalog", message: "second" }
    ])
  })

  it("finds the terminal outcome only when the last ended link is done or parked", () => {
    expect(Event.terminal([])).toBeUndefined()
    expect(Event.terminal([{ _tag: "LinkEnded", link: 0, outcome: Outcome.to(script) }])).toBeUndefined()
    expect(Event.terminal([
      { _tag: "LinkEnded", link: 0, outcome: Outcome.to(script) },
      { _tag: "LinkEnded", link: 1, outcome: Outcome.done("x") }
    ])).toEqual(Outcome.done("x"))
    expect(Event.terminal([{ _tag: "LinkEnded", link: 0, outcome: Outcome.park("timer", "t") }]))
      .toEqual(Outcome.park("timer", "t"))
  })
})

describe("Event chain scoping", () => {
  it("keeps root, child, and nested child events apart when links and ordinals collide", () => {
    const child = "/1.0"
    const nested = "/1.0/1.0"
    const childScript = Script.make("return done(1)")
    const events: ReadonlyArray<Event.Event> = [
      { _tag: "ChainStarted", chain: child, envelope: null, goal: "child" },
      { _tag: "LinkEnded", chain: child, link: 0, outcome: Outcome.to(childScript) },
      { _tag: "LinkAuthored", chain: child, link: 1, script: childScript },
      { _tag: "LinkAuthored", link: 1, script },
      settledCall(1, 0, "root"),
      { ...settledCall(1, 0, "child"), chain: child },
      { ...settledCall(1, 0, "nested"), chain: nested },
      rejection(1, 1, "root"),
      { ...rejection(1, 1, "child"), chain: child },
      { ...rejection(1, 1, "nested"), chain: nested }
    ]

    expect(Event.started(events)).toBe(false)
    expect(Event.started(events, child)).toBe(true)
    expect(Event.started(events, nested)).toBe(false)
    expect(Event.linkCount(events)).toBe(0)
    expect(Event.linkCount(events, child)).toBe(1)
    expect(Event.linkCount(events, nested)).toBe(0)
    expect(Event.authored(events, 1)).toEqual(script)
    expect(Event.authored(events, 1, child)).toEqual(childScript)
    expect(Event.authored(events, 1, nested)).toBeUndefined()

    for (const [chain, name] of [["", "root"], [child, "child"], [nested, "nested"]] as const) {
      expect(Event.settled(events, 1, chain).get(0)?.name).toBe(name)
      expect(Event.rejected(events, 1, chain).get(1)?.observation.message).toBe(name)
      expect(Event.observations(events, 1, chain)).toEqual([{ kind: "catalog", message: name }])
    }
  })
})
