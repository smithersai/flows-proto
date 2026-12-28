import { expect, test } from "bun:test"
import { parseWorkflowYaml } from "./CiMatrix"

test("CI parser extracts jobs, smthrs targets, and matrix axes", () => {
  const workflow = parseWorkflowYaml(".github/workflows/ci.yml", `
name: ci
jobs:
  verify:
    name: Verify targets
    strategy:
      matrix:
        shard: [1/3, 2/3, 3/3]
        os:
          - ubuntu-latest
          - macos-latest
    steps:
      - run: pnpm smthrs test '//src:test'
      - run: smthrs //src:lint
`)
  expect(workflow.name).toBe("ci")
  expect(workflow.jobs).toEqual([{ name: "Verify targets", targets: ["//src:test", "//src:lint"], matrix: { shard: ["1/3", "2/3", "3/3"], os: ["ubuntu-latest", "macos-latest"] } }])
})

test("blank lines and column-0 comments do not end the jobs block", () => {
  const workflow = parseWorkflowYaml(".github/workflows/ci.yml", `jobs:
  first:
    steps:
      - run: smthrs test //src:first

  second:
    steps:
      - run: smthrs test //src:second
# the last job
  third:
    steps:
      - run: smthrs test //src:third
`)
  expect(workflow.jobs).toEqual([
    { name: "first", targets: ["//src:first"] },
    { name: "second", targets: ["//src:second"] },
    { name: "third", targets: ["//src:third"] }
  ])
})

test("the workflow name is read from a multi-line file", () => {
  const yaml = "# Managed by hand\nname: Continuous Integration\non: [push]\njobs:\n"
  expect(parseWorkflowYaml(".github/workflows/ci.yml", yaml).name).toBe("Continuous Integration")
  expect(parseWorkflowYaml(".github/workflows/ci.yml", "on: [push]\njobs:\n  a:\n    name: Job\n").name).toBe("ci")
})
