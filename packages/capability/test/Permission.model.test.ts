import { strictEqual } from "node:assert"
import { describe, expect, it } from "vitest"
import { CapabilityPattern, make } from "../src/Capability.ts"
import { evaluate, Rule } from "../src/Permission.ts"

const oneUnit = new CapabilityPattern({ action: "fs:*", resource: "src/?.ts" })
const anyRead = new CapabilityPattern({ action: "fs:read", resource: "src/*.ts" })
const effects = ["ask", "allow", "deny"] as const

describe("Permission.evaluate over ordered rulesets", () => {
  // All four overlaps. Backslashes normalize to slashes, and the emoji takes
  // two UTF-16 units, so it cannot fill a single question mark.
  it.each([
    { request: make("fs:read", "src\\a.ts"), oneUnitMatches: true, anyReadMatches: true },
    { request: make("fs:write", "src\\a.ts"), oneUnitMatches: true, anyReadMatches: false },
    { request: make("fs:read", "src/😀.ts"), oneUnitMatches: false, anyReadMatches: true },
    { request: make("fs:write", "src/😀.ts"), oneUnitMatches: false, anyReadMatches: false }
  ])("agrees with the decision table for $request.action $request.resource", ({
    request,
    oneUnitMatches,
    anyReadMatches
  }) => {
    // Label each choice independently of matches(). Absence of a decision
    // falls through to an earlier set, whereas an explicit ask replaces it.
    const choices = effects.flatMap((effect) => [
      { rule: new Rule({ effect, pattern: oneUnit }), decision: oneUnitMatches ? effect : undefined },
      { rule: new Rule({ effect, pattern: anyRead }), decision: anyReadMatches ? effect : undefined }
    ])
    const sets = [
      [],
      ...choices.map((a) => [a]),
      ...choices.flatMap((a) => choices.map((b) => [a, b]))
    ].map((entries) => ({
      rules: entries.map(({ rule }) => rule),
      label: entries.map(({ rule }) => `${rule.effect} ${rule.pattern.action}`).join(", ") || "empty",
      decision: entries.filter(({ decision }) => decision !== undefined).at(-1)?.decision
    }))

    // Each of the three positions independently ranges over 1 + 6 + 36
    // ordered lists, including duplicates and empty configured rulesets.
    let checked = 0
    for (const configured of sets) {
      for (const session of sets) {
        for (const tool of sets) {
          const policy = [configured.rules, session.rules, tool.rules]
          const expected = configured.decision === "deny"
            ? "deny"
            : tool.decision ?? session.decision ?? configured.decision ?? "ask"
          const label = `${configured.label} | ${session.label} | ${tool.label}`
          strictEqual(evaluate(policy, request), expected, label)
          checked++
        }
      }
    }
    expect(checked).toBe(79_507)
  })
})
