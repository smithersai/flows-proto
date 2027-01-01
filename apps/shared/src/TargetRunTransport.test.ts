import { describe, expect, test } from "bun:test"
import { TargetRunMessageSchema, type TargetRunFrame } from "./LocalApp"
import { criticalPath, RunReplayResponseSchema, TargetRunEventSchema, type TargetRunEvent } from "./TargetGraph"

const runId = "run-1"
const label = "//:check"
const fast = "//src:lint"
const slow = "//src:test"
const run = { runId, repoId: "repo-1", label, labels: [label], status: "done", startedAt: 10, endedAt: 15 }

// The live client and recorded events use separate discriminated unions.
// Require a sample for each variant and compare both parsers to the wire input.
type Frame = TargetRunFrame | TargetRunEvent
const frames = {
  started: { type: "started", runId, label, labels: [label], at: 10 },
  stdout: { type: "stdout", label: slow, data: "passed\n" },
  stderr: { type: "stderr", label: fast, data: "warning\n" },
  node: { type: "node", at: 15, node: { label: slow, status: "ran", durationMs: 5, exitCode: 0 } },
  summary: {
    type: "summary",
    at: 15,
    summary: { total: 3, hit: 1, ran: 2, failed: 0, skipped: 0, durationMs: 5, ok: true, criticalPath: [slow, label] }
  },
  exit: { type: "exit", code: 0 },
  error: { type: "error", message: "run interrupted" }
} satisfies { [K in Frame["type"]]: Extract<Frame, { type: K }> }

const message = <T>(frame: T) => ({ type: "target-run", runId, frame }) as const

describe("target run sequence numbers", () => {
  for (const frame of Object.values(frames)) {
    test(`${frame.type} keeps optional sequence numbers and rejects invalid values`, () => {
      for (const seq of [undefined, 0, 1, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
        const event = seq === undefined ? frame : { ...frame, seq }
        expect(TargetRunMessageSchema.parse(message(event))).toStrictEqual(message(event))
        expect(TargetRunEventSchema.parse(event)).toStrictEqual(event)
      }
      for (const seq of [-1, 0.5, 2 ** 53, "0", null, false]) {
        const event = { ...frame, seq }
        const live = TargetRunMessageSchema.safeParse(message(event))
        const replay = RunReplayResponseSchema.safeParse({ run, events: [frames.started, event] })
        const context = `seq = ${JSON.stringify(seq)}`
        expect(
          live.error?.issues.map((issue) => issue.path),
          context
        ).toEqual([["frame", "seq"]])
        expect(
          replay.error?.issues.map((issue) => issue.path),
          context
        ).toEqual([["events", 1, "seq"]])
      }
    })
  }

  test("replay keeps same-millisecond updates ordered and the settled timing changes the critical path", () => {
    const events: TargetRunEvent[] = [
      frames.started,
      { type: "node", at: 10, node: { label, status: "pending" } },
      { type: "node", at: 10, node: { label: slow, status: "running" } },
      frames.stderr,
      { type: "node", at: 15, node: { label: fast, status: "ran", durationMs: 2 } },
      frames.stdout,
      frames.node,
      { type: "node", at: 15, node: { label, status: "hit", durationMs: 0 } },
      frames.summary,
      frames.exit
    ]
    const numbered = events.map((event, seq) => ({ ...event, seq }))
    const live = numbered.map((event) => TargetRunMessageSchema.parse(message(event)).frame)
    const replay = RunReplayResponseSchema.parse({ run, events: live })
    expect(replay.events).toStrictEqual(numbered)

    const edges = [
      { from: label, to: fast, kind: "gates" },
      { from: label, to: slow, kind: "deps" }
    ] as const
    const pathAt = (cursor: number) =>
      criticalPath(
        replay.events.flatMap((event) =>
          event.type === "node" && event.seq !== undefined && event.seq <= cursor ? [event.node] : []
        ),
        edges
      )
    expect(pathAt(5)).toEqual([fast, label])
    expect(pathAt(6)).toEqual([slow, label])
    expect(pathAt(9)).toEqual(frames.summary.summary.criticalPath)
  })
})
