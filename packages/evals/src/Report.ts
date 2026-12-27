/**
 * Canonical JSON and Markdown regression reports.
 *
 * @see docs/specs/Concepts/Scoring.md
 * @since 0.1.0
 */
import type { Report as RegressionReport } from "./Regression.ts"

const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

const canonical = (value: unknown, ancestors: ReadonlyArray<object> = []): unknown => {
  if (typeof value === "bigint") return { $bigint: value.toString() }
  if (value !== null && typeof value === "object") {
    if (value instanceof Date) return value.toJSON()
    if (ancestors.includes(value)) return { $circular: true }
    const path = [...ancestors, value]
    const visit = (entry: unknown): unknown => canonical(entry, path)
    if (Array.isArray(value)) return value.map(visit)
    if (value instanceof Map) return { $map: Array.from(value, ([key, entry]) => [visit(key), visit(entry)]) }
    if (value instanceof Set) return { $set: Array.from(value, visit) }
    return Object.fromEntries(
      Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => compareText(a, b)).map((
        [key, entry]
      ) => [key, visit(entry)])
    )
  }
  return typeof value === "number" && Object.is(value, -0) ? 0 : value
}

/**
 * Serializes a regression report as stable, sorted-key JSON.
 *
 * Dates become ISO strings. Bigints, maps, sets, and circular references are
 * marked with `$bigint`, `$map`, `$set`, and `$circular` objects.
 *
 * @category serialization
 * @since 0.1.0
 * @slop
 */
export const json = (report: RegressionReport): string => `${JSON.stringify(canonical(report))}\n`

/**
 * Alias for {@link json}.
 *
 * @category serialization
 * @since 0.1.0
 * @slop
 */
export const renderJson = json

const cell = (value: string): string => value.replaceAll("|", "\\|").replaceAll("\n", " ")

/**
 * Renders a concise stable Markdown regression report.
 *
 * @category rendering
 * @since 0.1.0
 * @slop
 */
export const markdown = (report: RegressionReport): string => {
  const lines = [
    `# Evaluation report: ${report.suite}`,
    "",
    `- Regressions: ${report.regressions.length}`,
    `- Nondeterminism: ${report.nondeterminism.length}`,
    `- Missing observations: ${report.missing.length}`,
    `- Inconclusive observations: ${report.inconclusive.length}`,
    ""
  ]
  const failures = report.run.cases.flatMap((result) =>
    result.error === undefined ? [] : [{ case: result.case, message: result.error.message }]
  )
  if (failures.length > 0) {
    lines.push("## Target failures", "", "| Case | Error |", "| --- | --- |")
    for (const item of failures) lines.push(`| ${cell(item.case)} | ${cell(item.message)} |`)
    lines.push("")
  }
  if (report.regressions.length > 0) {
    lines.push(
      "## Regressions",
      "",
      "| Case | Scorer | Baseline | Actual | Drop |",
      "| --- | --- | ---: | ---: | ---: |"
    )
    for (const item of report.regressions) {
      lines.push(
        `| ${cell(item.case)} | ${cell(item.scorer)} | ${item.baseline.score.toFixed(6)} | ${
          item.actual.score.toFixed(6)
        } | ${item.drop.toFixed(6)} |`
      )
    }
    lines.push("")
  }
  if (report.nondeterminism.length > 0) {
    lines.push(
      "## Nondeterminism",
      "",
      "| Case | Scorer | Step key | Baseline | Actual | Delta |",
      "| --- | --- | --- | ---: | ---: | ---: |"
    )
    for (const item of report.nondeterminism) {
      lines.push(
        `| ${cell(item.case)} | ${cell(item.scorer)} | ${cell(item.actual.stepKey)} | ${
          item.baseline.score.toFixed(6)
        } | ${item.actual.score.toFixed(6)} | ${item.delta.toFixed(6)} |`
      )
    }
    lines.push("")
  }
  return `${lines.join("\n").trim()}\n`
}

/**
 * Alias for {@link markdown}.
 *
 * @category rendering
 * @since 0.1.0
 * @slop
 */
export const renderMarkdown = markdown
