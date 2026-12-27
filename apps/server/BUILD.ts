/**
 * Targets for the Worker application: the typecheck and the unit suite.
 *
 * `pnpm run check` and `pnpm test` used to reach this package only through the
 * recursive root scripts, which the target graph cannot plan. These targets are
 * the same gates as declarations, so the pipeline runs them by label and a red
 * suite re-keys on the sources it reads.
 *
 * The suite runs under Bun, which is what the app's own scripts use, so the
 * runtime is the root Bun declaration and nothing here spells `bun` into an
 * argv.
 */
import { Smithers } from "@smthrs/targets"
import { bunRuntime, packageManager } from "../../BUILD.ts"

const cwd = "apps/server"

/**
 * Both gates consume the shared modules through package exports. Expand their
 * glob relative to the shared package so the server's package boundary does
 * not exclude it.
 *
 * @since 0.1.0
 * @category inputs
 */
export const sharedSources = Smithers.Filegroup({
  cwd: "apps/shared",
  srcs: [Smithers.file("//apps/shared/package.json"), Smithers.glob("src/**/*.ts", { exclude: ["src/**/*.test.ts"] })]
})

/** The Worker sources and the operator scripts the suite covers. */
const sources = [
  Smithers.glob("//apps/server/src/**/*.ts"),
  Smithers.glob("//apps/server/scripts/**/*.ts")
]

/**
 * Checks the Worker against its own tsconfig.
 *
 * @since 0.1.0
 * @category build
 */
export const check = Smithers.Typecheck({
  packageManager,
  srcs: sources,
  deps: [sharedSources],
  tsconfig: Smithers.file("tsconfig.json"),
  buildMode: false,
  incremental: false,
  cwd
})

/**
 * The unit suite: everything under `src/` and `scripts/`, including the canary
 * wiring checks.
 *
 * @since 0.1.0
 * @category test
 */
export const unitTests = Smithers.NodeTest({
  runtime: bunRuntime,
  runner: Smithers.testSuite(["src", "scripts"]),
  // The seed-allowlist tests also execute a JavaScript script outside the tsconfig.
  srcs: [...sources, Smithers.glob("//apps/server/scripts/**/*.mjs")],
  deps: [sharedSources],
  cwd
})
