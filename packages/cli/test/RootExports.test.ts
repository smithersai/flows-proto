import { Forensics } from "@smthrs/cli"
import * as Subpath from "@smthrs/cli/Forensics"
import { expect, it } from "vitest"

it("exposes the same forensic projections at the package root and subpath", () => {
  expect(Forensics.digest).toBe(Subpath.digest)
  expect(Forensics.renderDiagnosis).toBe(Subpath.renderDiagnosis)
  expect(Forensics.renderTranscript).toBe(Subpath.renderTranscript)
  expect(Forensics.eventLine).toBe(Subpath.eventLine)
})
