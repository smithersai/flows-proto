import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  evaluateExpression,
  interpolate,
  localEquivalents,
  parseWorkflow,
  stripComment
} from "./release-rehearsal.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const release = parseWorkflow(
  readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8")
)

/** The contexts the runner would build for a tag push. */
const pushContexts = (tag) => ({
  github: { event_name: "push", ref_name: tag },
  inputs: {},
  runner: { temp: "/tmp/runner" },
  env: {}
})

/** The contexts the runner would build for a dispatched run. */
const dispatchContexts = (tag, dryRun) => ({
  github: { event_name: "workflow_dispatch", ref_name: "main" },
  inputs: { releaseTag: tag, dryRun },
  runner: { temp: "/tmp/runner" },
  env: {}
})

const jobEnv = (contexts) =>
  Object.fromEntries(
    Object.entries(release.jobs.publish.env).map(([key, value]) => [key, interpolate(value, contexts)])
  )

const step = (name) => release.jobs.publish.steps.find((candidate) => candidate.name === name)

const condition = (source, contexts) =>
  evaluateExpression(String(source).replaceAll(/\$\{\{|\}\}/g, ""), contexts)

test("parseWorkflow reads mappings, sequences, block scalars, and comments", () => {
  const parsed = parseWorkflow([
    "name: Example",
    "# a comment",
    "on:",
    "  push:",
    "    tags:",
    '      - "v*"',
    "jobs:",
    "  publish:",
    "    env:",
    "      TAG: ${{ github.ref_name }}",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "      - name: Two lines",
    "        if: env.DRY_RUN != 'true'",
    "        run: |",
    "          echo one  # not a yaml comment",
    "",
    "          echo two",
    ""
  ].join("\n"))

  assert.equal(parsed.name, "Example")
  assert.deepEqual(parsed.on.push.tags, ["v*"])
  assert.equal(parsed.jobs.publish.env.TAG, "${{ github.ref_name }}")
  assert.deepEqual(parsed.jobs.publish.steps[0], { uses: "actions/checkout@v4" })
  assert.equal(parsed.jobs.publish.steps[1].if, "env.DRY_RUN != 'true'")
  assert.equal(parsed.jobs.publish.steps[1].run, "echo one  # not a yaml comment\n\necho two\n")
})

test("parseWorkflow reads scalar flow sequences and rejects unsupported flow collections", () => {
  const parsed = parseWorkflow("on:\n  push:\n    branches: [main, 'release/*']\n")
  assert.deepEqual(parsed.on.push.branches, ["main", "release/*"])
  assert.throws(
    () => parseWorkflow("on:\n  push:\n    branches: [[main]]\n"),
    /nested flow collections are unsupported/
  )
})

test("parseWorkflow fails closed on duplicate keys and unconsumed syntax", () => {
  assert.throws(() => parseWorkflow("name: one\nname: two\n"), /duplicate mapping key: name/)
  assert.throws(() => parseWorkflow("name: one\nunsupported syntax\njobs: {}\n"), /unsupported workflow syntax at line 2/)
})

test("stripComment leaves a hash inside quotes alone", () => {
  assert.equal(stripComment("value # trailing"), "value")
  assert.equal(stripComment("\"a # b\" # trailing"), "\"a # b\"")
  assert.equal(stripComment("no-comment"), "no-comment")
})

test("evaluateExpression implements the GitHub operator subset", () => {
  const contexts = { env: { DRY_RUN: "true" }, inputs: { dryRun: false, tag: "" } }
  assert.equal(evaluateExpression("env.DRY_RUN == 'true'", contexts), true)
  assert.equal(evaluateExpression("env.DRY_RUN != 'true'", contexts), false)
  assert.equal(evaluateExpression("!(env.DRY_RUN == 'true')", contexts), false)
  assert.equal(evaluateExpression("inputs.tag != '' && inputs.tag || 'fallback'", contexts), "fallback")
  assert.equal(evaluateExpression("inputs.missing", contexts), undefined)
  assert.throws(() => evaluateExpression("env.DRY_RUN =~ 'x'", contexts), /unsupported expression/)
})

const tag = "v0.1.0-next.0"
for (const [scenario, contexts, expectedTag, dryRun] of [
  ["tag push", pushContexts(tag), tag, false],
  ["dry dispatch with tag", dispatchContexts(tag, true), tag, true],
  ["dry dispatch without tag", dispatchContexts("", true), "main", true],
  ["live dispatch with tag", dispatchContexts(tag, false), tag, false],
  ["live dispatch without tag", dispatchContexts("", false), "main", false]
]) {
  test(`release tag and publication conditions for ${scenario}`, () => {
    const env = jobEnv(contexts)
    assert.equal(env.RELEASE_TAG, expectedTag)
    assert.equal(env.DRY_RUN, String(dryRun))
    const runner = { ...contexts, env }
    assert.equal(condition(step("Publish packages in dependency order").if, runner), !dryRun)
    assert.equal(condition(step("Report the skipped publication").if, runner), dryRun)
  })
}

test("runner temporary paths stay at step scope, where GitHub permits the runner context", () => {
  assert.equal(release.jobs.publish.env.PACK_DIR, undefined)
  assert.equal(release.jobs.publish.env.PUBLISH_ORDER, undefined)
  assert.equal(step("Pack and smoke-test release artifacts").env.PACK_DIR, "${{ runner.temp }}/release-packs")
  assert.equal(step("Compute the publish plan").env.PUBLISH_ORDER, "${{ runner.temp }}/publish-order.txt")
  assert.equal(step("Publish packages in dependency order").env.PACK_DIR, "${{ runner.temp }}/release-packs")
  assert.equal(step("Report the skipped publication").env.PUBLISH_ORDER, "${{ runner.temp }}/publish-order.txt")
})

test("every gate runs on both paths; only publication is conditional", () => {
  const conditional = release.jobs.publish.steps
    .filter((candidate) => candidate.if !== undefined)
    .map((candidate) => candidate.name)

  assert.deepEqual(conditional, [
    "Publish packages in dependency order",
    "Report the skipped publication"
  ])
})

test("the rehearsal driver documents a local equivalent for every action the release uses", () => {
  const undocumented = release.jobs.publish.steps
    .filter((candidate) => candidate.uses !== undefined)
    .map((candidate) => candidate.uses.split("@")[0])
    .filter((action) => !(action in localEquivalents))

  assert.deepEqual(undocumented, [])
})

test("the dispatch inputs keep the rehearsal safe by default", () => {
  const inputs = release.on.workflow_dispatch.inputs
  assert.equal(inputs.dryRun.type, "boolean")
  assert.equal(inputs.dryRun.default, true)
  assert.equal(inputs.releaseTag.default, "")
})
