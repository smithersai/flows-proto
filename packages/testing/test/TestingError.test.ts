/**
 * Stable source-parity failures:
 * `docs/reference/test-parity.md` and
 * `docs/specs/Research/Smithers Test Parity 2026-07-28.md`.
 */
import { describe, expect, it } from "vitest"
import * as TestingError from "../src/TestingError.ts"

describe("TestingError", () => {
  it("represents approval fail timeouts as TASK_TIMEOUT failures", () => {
    const error = new TestingError.TaskTimeoutError({
      requestId: "approval-1",
      policy: "fail",
      requestedAtLogicalTimeMillis: 10,
      timedOutAtLogicalTimeMillis: 20
    })

    expect(error.code).toBe("TASK_TIMEOUT")
    expect(error.policy).toBe("fail")
  })

  it("represents exhausted loop bounds as RALPH_MAX_REACHED failures", () => {
    const error = new TestingError.RalphMaxReachedError({
      loopId: "loop-1",
      maxIterations: 8
    })

    expect(error.code).toBe("RALPH_MAX_REACHED")
    expect(error.maxIterations).toBe(8)
  })
})

describe("TestingError.Code", () => {
  it("lists each code once and includes constructor-defaulted codes", () => {
    const literals = TestingError.Code.members.map((member) => member.literal)
    const defaultedCodes = [
      new TestingError.ConformanceViolation({ pin: "pin-1", message: "violated" }).code,
      new TestingError.UnscriptedModelError({ request: { prompt: "hello" } }).code,
      new TestingError.ReplayHarnessMismatchError({ expected: "a", actual: "b" }).code,
      new TestingError.FixtureDivergenceError({ index: 0, field: "prompt", expected: "a", actual: "b" }).code,
      new TestingError.ExactlyOnceUnsupportedError({ message: "unsupported" }).code,
      new TestingError.CapabilityContractError({ capability: "journal", operation: "append" }).code
    ]

    expect(new Set(literals).size).toBe(literals.length)
    expect(defaultedCodes).toEqual([
      "conformance_violation",
      "unscripted_model",
      "REPLAY_HARNESS_MISMATCH",
      "fixture_divergence",
      "EXACTLY_ONCE_UNSUPPORTED",
      "capability_contract_violation"
    ])
    expect(literals).toEqual(expect.arrayContaining(defaultedCodes))
  })

  it("keeps expected and actual capability codes distinct when provided", () => {
    const details = { capability: "journal", operation: "append" }
    const error = new TestingError.CapabilityContractError({
      ...details,
      expectedCode: "missing",
      actualCode: "conflict"
    })
    expect(error.operation).toBe("append")
    expect(error.expectedCode).toBe("missing")
    expect(error.actualCode).toBe("conflict")

    const omitted = new TestingError.CapabilityContractError(details)
    expect(omitted.operation).toBe("append")
    expect(omitted.expectedCode).toBeUndefined()
    expect(omitted.actualCode).toBeUndefined()
  })
})
