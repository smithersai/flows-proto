import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as Config from "../src/Config.ts"

class Setting {
  count = 1
}

describe("Config.merge", () => {
  it("replaces dates, maps and class instances by identity in either direction", () => {
    for (const value of [new Date(1), new Map([["key", 2]]), new Setting()]) {
      expect(Config.merge({ value: {} }, { value }).value).toBe(value)
      const record = { next: true }
      expect(Config.merge({ value }, { value: record }).value).toBe(record)
    }
    const at = new Date(1)
    expect(Config.merge({ ns: { at: new Date(0) } }, { ns: { at } }).ns.at).toBe(at)
  })

  it("merges null-prototype records by key", () => {
    const patch = Object.assign(Object.create(null), { added: 2 })
    expect(Config.merge({ kept: 1 }, patch)).toEqual({ kept: 1, added: 2 })
  })

  it("merges matching cycles without conflating distinct patches", () => {
    const a: Record<string, unknown> = { kept: 1 }
    const b: Record<string, unknown> = { added: 2 }
    a.self = a
    b.self = b
    const result = Config.merge({ left: a, right: a }, { left: b, right: { added: 3 } })
    expect(result.left.self).toBe(result.left)
    expect(result.left.kept).toBe(1)
    expect(result.left.added).toBe(2)
    expect(result.right.added).toBe(3)
  })
})

describe("Config.resolve", () => {
  it("freezes snapshots through arrays without freezing the caller's objects", async () => {
    const rule = { enabled: true }
    const rules = [[rule]]
    const ns = { rules, first: rule }
    const result = (await Effect.runPromise(Config.resolve({ ns }))).ns as typeof ns
    expect(Object.isFrozen(result.rules[0]?.[0])).toBe(true)
    expect(Object.isFrozen(result.rules[0])).toBe(true)
    expect(Object.isFrozen(result.rules)).toBe(true)
    expect(result.first).toBe(result.rules[0]?.[0])
    expect(result).not.toBe(ns)
    expect(Object.isFrozen(ns)).toBe(false)
    rules.push([])
    rule.enabled = false
    expect(result.first.enabled).toBe(true)
    expect(result.rules).toHaveLength(1)
  })

  it("preserves cyclic references and null prototypes in the resolved graph", async () => {
    const ns: Record<string, unknown> = Object.create(null)
    ns.self = ns
    const result = (await Effect.runPromise(Config.resolve({ ns }))).ns as typeof ns
    expect(result.self).toBe(result)
    expect(Object.getPrototypeOf(result)).toBeNull()
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(ns)).toBe(false)
  })

  it("retains opaque runtime values without freezing them", async () => {
    const ns = { bytes: new Uint8Array([1]), setting: new Setting() }
    const result = (await Effect.runPromise(Config.resolve({ ns }))).ns as typeof ns
    expect(result.bytes).toBe(ns.bytes)
    expect(result.setting).toBe(ns.setting)
    expect(Object.isFrozen(ns.setting)).toBe(false)
  })

  it("reports unreadable namespace properties as config_invalid", async () => {
    const ns = {
      get label(): string {
        throw new Error("no value")
      }
    }
    const failure = await Effect.runPromise(Effect.flip(Config.resolve({ ns })))
    expect(failure.code).toBe("config_invalid")
  })

  it("keeps the explicit deepFreeze utility in place for cyclic arrays", () => {
    const item = { enabled: true }
    const list: Array<unknown> = [item]
    list.push(list)
    expect(Config.deepFreeze(list)).toBe(list)
    expect(Object.isFrozen(list)).toBe(true)
    expect(Object.isFrozen(item)).toBe(true)
  })
})
