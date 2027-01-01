import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as SuperviseRuntime from "../src/SuperviseRuntime.ts"
import * as TestSuperviseRuntime from "../src/test/TestSuperviseRuntime.ts"

const candidate: SuperviseRuntime.QuotaDueCandidate = {
  _tag: "quota-due",
  resetAtMs: 0,
  runRow: {
    runId: "run-1",
    status: "suspended",
    createdAtMs: 0,
    startedAtMs: 0,
    finishedAtMs: null,
    owner: null,
    heartbeatAtMs: null,
    claim: null,
    claimedAtMs: null,
    parentRunId: null,
    cancelRequestedAtMs: null,
    stateJson: "{}"
  }
}
const lease: SuperviseRuntime.ResumeLease = {
  runId: candidate.runRow.runId,
  claimant: { hostId: "host", pid: 1, nonce: "first" },
  candidate
}

describe("TestSuperviseRuntime", () => {
  it("records resumes and exposes mutable candidates and failures", async () => {
    const testRuntime = TestSuperviseRuntime.make({ candidates: [candidate] })
    expect(await Effect.runPromise(testRuntime.runtime.scan(0))).toEqual([candidate])

    await Effect.runPromise(testRuntime.runtime.resume(lease))
    expect(testRuntime.resumes).toEqual([lease])

    await Effect.runPromise(testRuntime.setCandidates([]))
    expect(await Effect.runPromise(testRuntime.runtime.scan(1))).toEqual([])

    const refusal = new SuperviseRuntime.ResumeError({
      code: "claim_lost",
      message: "another supervisor won",
      cause: undefined
    })
    await Effect.runPromise(testRuntime.setResumeError(refusal))
    expect(await Effect.runPromise(Effect.flip(testRuntime.runtime.resume(lease)))).toBe(refusal)

    await Effect.runPromise(testRuntime.setResumeError(undefined))
    await Effect.runPromise(testRuntime.runtime.resume(lease))
    expect(testRuntime.resumes).toEqual([lease, lease, lease])
  })

  it("provides the runtime as a layer and reports its controls", async () => {
    let controls: TestSuperviseRuntime.TestSuperviseRuntime | undefined
    const scanned = await Effect.runPromise(
      Effect.gen(function*() {
        const runtime = yield* SuperviseRuntime.SuperviseRuntime
        return yield* runtime.scan(0)
      }).pipe(
        Effect.provide(TestSuperviseRuntime.layer({ candidates: [candidate] }, (ready) => {
          controls = ready
        }))
      )
    )

    expect(scanned).toEqual([candidate])
    expect(controls?.runtime).toBeDefined()

    const defaults = await Effect.runPromise(
      Effect.gen(function*() {
        const runtime = yield* SuperviseRuntime.SuperviseRuntime
        return yield* runtime.scan(0)
      }).pipe(Effect.provide(TestSuperviseRuntime.layer()))
    )
    expect(defaults).toEqual([])
  })

  it("isolates retries and control changes across independent builds of the same layer", async () => {
    const failure = new SuperviseRuntime.ResumeError({
      code: "resume_failed",
      message: "driver unavailable",
      cause: { attempt: 1 }
    })
    const builds: Array<TestSuperviseRuntime.TestSuperviseRuntime> = []
    const layer = TestSuperviseRuntime.layer({ candidates: [candidate], resumeError: failure }, (ready) => {
      builds.push(ready)
    })
    const nextLease = { ...lease, claimant: { ...lease.claimant, pid: 2, nonce: "second" } }
    const program = Effect.gen(function*() {
      const runtime = yield* SuperviseRuntime.SuperviseRuntime
      const controls = builds.at(-1)
      if (!controls) throw new Error("Missing controls for the provided runtime")
      expect(controls.runtime).toBe(runtime)
      expect(yield* runtime.scan(0)).toEqual([candidate])

      const retry = runtime.resume(lease).pipe(Effect.retry({ times: 1 }))
      expect(controls.resumes).toEqual([])
      expect(yield* Effect.flip(retry)).toBe(failure)
      expect(controls.resumes).toEqual([lease, lease])

      yield* controls.setResumeError(undefined)
      yield* controls.setCandidates([])
      yield* runtime.resume(nextLease)
      expect(yield* runtime.scan(1)).toEqual([])
      return controls.resumes
    }).pipe(Effect.provide(layer))

    const first = await Effect.runPromise(program)
    const second = await Effect.runPromise(program)
    expect(builds).toHaveLength(2)
    expect(first).not.toBe(second)
    expect(first).toEqual([lease, lease, nextLease])
    expect(second).toEqual([lease, lease, nextLease])
  })
})
