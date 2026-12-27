import { describe, expect, test } from "bun:test"
import { CardSchema } from "./Cards"

/*
 * The repo-plugin card (apps/ui/docs/LOCAL-APP.md "Cards"): the repository's
 * parsed `.smithers/UI.json` manifest embedded in the transcript, one Run
 * affordance per entry riding the existing target.run flow.
 */

const base = { id: "repo-plugin-r1", title: "Aomi", status: "active", createdAt: 0, ordinal: 0 }

const manifest = {
  schemaVersion: 1,
  name: "aomi",
  title: "Aomi",
  summary: "Cross-repo workflows.",
  groups: [{ id: "checks", title: "Checks", kind: "check" }],
  entries: [
    {
      id: "check",
      group: "checks",
      workspace: ".",
      label: "//:check",
      title: "Check everything",
      summary: "One gate.",
      approval: false,
      agentic: false
    }
  ]
}

describe("the repo-plugin card", () => {
  test("carries the repo id and the parsed manifest", () => {
    const card = CardSchema.parse({ ...base, kind: "repo-plugin", payload: { repoId: "r1", manifest } })
    expect(card.kind).toBe("repo-plugin")
    if (card.kind !== "repo-plugin") return
    expect(card.payload.repoId).toBe("r1")
    expect(card.payload.manifest.entries[0]).toMatchObject({ approval: false, agentic: false })
  })

  test("a payload without the manifest is rejected", () => {
    expect(CardSchema.safeParse({ ...base, kind: "repo-plugin", payload: { repoId: "r1" } }).success).toBe(false)
  })
})

describe("the status card", () => {
  const parseProgress = (payload: { progress?: number }) =>
    CardSchema.safeParse({ ...base, id: "status-1", kind: "status", payload })

  test("progress is optional and accepts both ends of the 0..1 range", () => {
    for (const payload of [{}, { progress: 0 }, { progress: 0.5 }, { progress: 1 }]) {
      const result = parseProgress(payload)
      expect(result.success).toBe(true)
      if (!result.success) continue
      expect(result.data.payload).toEqual(payload)
    }
  })

  test("progress outside the 0..1 range is rejected at the progress field", () => {
    for (const progress of [-0.01, 1.01, 50]) {
      const result = parseProgress({ progress })
      expect(result.success).toBe(false)
      if (result.success) continue
      expect(result.error.issues.map((issue) => issue.path)).toEqual([["payload", "progress"]])
    }
  })
})

test("grant confirmation requires a positive dollar amount", () => {
  const grant = (amountUsd: number) =>
    CardSchema.safeParse({ ...base, kind: "grant-confirm", payload: { login: "ada", amountUsd, phase: "confirm" } })
  expect(grant(0.01).success).toBe(true)
  for (const value of [0, -0.01]) {
    const result = grant(value)
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(["payload", "amountUsd"])
  }
})
