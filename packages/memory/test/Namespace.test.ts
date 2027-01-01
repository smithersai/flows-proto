import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Namespace from "../src/Namespace.ts"

describe("Namespace", () => {
  it("decodes the four structured namespace kinds", () => {
    const decode = Schema.decodeUnknownSync(Namespace.Namespace)
    for (const kind of ["flow", "agent", "user", "global"] as const) {
      expect(decode({ kind, id: "bank-1" })).toEqual({ kind, id: "bank-1" })
    }
    expect(() => decode({ kind: "run", id: "bank-1" })).toThrow()
    expect(() => decode({ kind: "flow", id: "" })).toThrow()
  })

  it("enforces the tag vocabulary and 16-tag cap", () => {
    const decode = Schema.decodeUnknownSync(Namespace.Tags)
    expect(decode(["branch:main", "stream:checkout", "source:run", "scope:project"])).toEqual([
      "branch:main",
      "stream:checkout",
      "source:run",
      "scope:project"
    ])
    expect(() => decode(["custom:value"])).toThrow()
    expect(() => decode(["scope:"])).toThrow()
    expect(() => decode(Array.from({ length: 17 }, (_, index) => `scope:${index}`))).toThrow()
  })

  it("evaluates leaf match modes with Smithers wildcard semantics", () => {
    const tags = ["branch:main", "scope:project"]
    expect(Namespace.matches({ tags: ["branch:main"] }, tags)).toBe(true)
    expect(Namespace.matches({ tags: ["branch:other"] }, [])).toBe(true)
    expect(Namespace.matches({ tags: ["branch:main", "scope:other"], match: "all" }, tags)).toBe(false)
    expect(Namespace.matches({ tags: ["branch:main"], match: "all" }, [])).toBe(true)
    expect(Namespace.matches({ tags: ["branch:main"], match: "any_strict" }, [])).toBe(false)
    expect(Namespace.matches({ tags: ["branch:main", "scope:project"], match: "all_strict" }, tags)).toBe(true)
    expect(Namespace.matches({ tags: ["branch:main"], match: "exact" }, tags)).toBe(false)
    expect(
      Namespace.matches({ tags: ["scope:project", "branch:main"], match: "exact" }, tags)
    ).toBe(true)
  })

  it("combines tag groups with and, or, and not", () => {
    const group: Namespace.TagGroup = {
      and: [
        {
          or: [
            { tags: ["branch:main"], match: "all_strict" },
            { tags: ["branch:release"], match: "all_strict" }
          ]
        },
        { not: { tags: ["scope:secret"], match: "any_strict" } }
      ]
    }
    expect(Namespace.matches(group, ["branch:main", "scope:project"])).toBe(true)
    expect(Namespace.matches(group, ["branch:main", "scope:secret"])).toBe(false)
    expect(Namespace.matches(group, ["branch:feature", "scope:project"])).toBe(false)
    expect(Schema.decodeUnknownSync(Namespace.TagGroup)(group)).toEqual(group)
  })

  it("decodes and matches leaves and their Boolean combinations against a bit-mask model", () => {
    // All lists of length 0–2, plus the full set. Use the same 14 lists on both
    // sides to cover every subset, reversed pairs and repeated tags.
    const atoms = ["branch:main", "branch:release", "scope:project"] as const
    const lists: ReadonlyArray<Namespace.Tags> = [
      [],
      ...atoms.map((a) => [a]),
      ...atoms.flatMap((a) => atoms.map((b) => [a, b])),
      atoms
    ]
    const mask = (tags: Namespace.Tags) =>
      atoms.reduce((bits, tag, i) => tags.includes(tag) ? bits | (1 << i) : bits, 0)
    const records = lists.map(mask)
    const modes = [undefined, "any", "all", "any_strict", "all_strict", "exact"] as const
    const leaves = lists.flatMap((tags) =>
      modes.map((match) => {
        const wanted = mask(tags)
        const truth = records.map((present) => {
          const common = present & wanted
          return {
            any: present === 0 || common !== 0,
            all: present === 0 || common === wanted,
            any_strict: common !== 0,
            all_strict: present !== 0 && common === wanted,
            exact: present === wanted
          }[match ?? "any"]
        })
        return { group: match === undefined ? { tags } : { tags, match }, truth }
      })
    )

    const decode = Schema.decodeUnknownSync(Namespace.TagGroup)
    const check = (group: Namespace.TagGroup, truth: ReadonlyArray<boolean>) => {
      const decoded = decode(group)
      const actual = lists.map((tags) => Namespace.matches(decoded, tags))
      const mismatch = actual.findIndex((value, i) => value !== truth[i])
      expect(actual, JSON.stringify({ group, record: lists[mismatch] })).toEqual(truth)
    }
    check({ and: [] }, lists.map(() => true))
    check({ or: [] }, lists.map(() => false))
    for (const { group, truth } of leaves) {
      check(group, truth)
      check({ not: group }, truth.map((value) => !value))
    }
    for (const left of leaves) {
      for (const right of leaves) {
        const pair = [left.group, right.group]
        check({ and: pair }, left.truth.map((value, i) => value && right.truth[i] === true))
        check({ or: pair }, left.truth.map((value, i) => value || right.truth[i] === true))
      }
    }
  })

  it("applies the 16-tag bound independently to each nested leaf", () => {
    const decode = Schema.decodeUnknownSync(Namespace.TagGroup)
    const allowed = Array.from({ length: 16 }, (_, i) => `scope:${i}`)
    const blocked = Array.from({ length: 16 }, (_, i) => `source:${i}`)
    const filter = (excluded: ReadonlyArray<string>) => ({
      and: [
        { tags: allowed, match: "any_strict" },
        { not: { or: [{ tags: excluded, match: "any_strict" }] } }
      ]
    })
    const group = decode(filter(blocked))
    expect(Namespace.matches(group, ["scope:15"])).toBe(true)
    expect(Namespace.matches(group, ["scope:15", "source:15"])).toBe(false)
    expect(() => decode(filter([...blocked, "source:16"]))).toThrow()
    // Matching ignores duplicates, but a repeated entry still consumes a tag slot.
    expect(() => decode(filter([...blocked, "source:15"]))).toThrow()
  })
})
