import { expect, test } from "@playwright/test"
import type { Locator, Page } from "@playwright/test"
import { existsSync, mkdirSync } from "node:fs"
import { resolve } from "node:path"

/*
 * The target-graph cards end to end (docs/LOCAL-APP.md "Cards: target
 * graph"), tier T1: the local origin in headless Chromium — no electrobun
 * shell, so this runs anywhere `pnpm -C apps/ui test:e2e` runs.
 *
 * The backend lane's routes land in parallel, so this spec drives the cards
 * from the dev fixture seam (dev/fixtureRunStream.ts) behind its explicit
 * localStorage flag, which is never on in the product path. Each card is
 * screenshotted into docs/screenshots/.
 */

test.skip(process.env.SMITHERS_CHAT_STUB === "0", "the stub suite; the real endpoint is the manual proof")

/* The committed force spec: a repository that declares targets, on every machine. */
const FIXTURE_REPO = resolve(__dirname, "../../../../packages/build-cli/test/fixtures/force-spec")
const SHOTS = resolve(__dirname, "../../docs/screenshots")

const FIXTURE_FLAG = "smithers.dev.targetGraphFixtures"

const card = (page: Page, kind: string): Locator => page.locator(`.smithers-card[data-kind="${kind}"]`)

const shoot = async (target: Locator, name: string): Promise<void> => {
  mkdirSync(SHOTS, { recursive: true })
  await target.screenshot({ path: resolve(SHOTS, `${name}.png`) })
}

/** Type a registered slash command into the composer and send it. */
const command = async (page: Page, text: string): Promise<void> => {
  await page.getByTestId("composer-input").fill(text)
  await page.getByTestId("composer-send").click()
}

test("every target-graph card renders against the fixture stream", async ({ page }) => {
  await page.addInitScript((flag) => {
    try {
      window.localStorage.clear()
      /* The explicit dev opt-in: the fixtures stand in for the backend routes. */
      window.localStorage.setItem(flag as string, "1")
    } catch {
      // Storage the browser refuses is the flag off, and the spec skips below.
    }
  }, FIXTURE_FLAG)
  test.skip(!existsSync(FIXTURE_REPO), `${FIXTURE_REPO} is not on this machine`)
  await page.goto("/")

  /* A repository has to be open: the commands resolve the single open repo. */
  page.once("dialog", (dialog) => void dialog.accept(FIXTURE_REPO))
  await page.getByTestId("chrome-open-repo").click()
  await expect(card(page, "repo")).toBeVisible({ timeout: 60_000 })

  // 1. The graph card: the typed DAG, laid out, with its counts line.
  await command(page, "/target.graph")
  const graph = card(page, "graph")
  await expect(graph).toBeVisible({ timeout: 30_000 })
  await expect(graph.locator(".graph-card-counts")).toContainText("targets")
  await expect(graph.locator("[data-label]").first()).toBeVisible()
  /*
   * The DAG has to be PAINTED, not merely mounted: React Flow's panes ask for
   * `height: 100%`, and against an indefinite canvas height that resolves to
   * zero — 82 nodes in the DOM, an empty card on screen. Assert the pane has
   * real height and that a node's box actually lands inside the canvas.
   */
  // A connection may run off the viewport, but it must not disappear behind
  // another target. Measure the painted SVG path in the same space as cards.
  const paths = graph.locator(".react-flow__edge-path")
  await expect(paths).toHaveCount(94)
  const occluded = await graph.evaluate((root) => {
    const nodes = Array.from(root.querySelectorAll<HTMLElement>(".react-flow__node"), (node) => ({
      id: node.dataset.id,
      box: node.getBoundingClientRect()
    }))
    const failures: string[] = []
    for (const path of root.querySelectorAll<SVGPathElement>(".react-flow__edge-path")) {
      const id = path.closest(".react-flow__edge")?.getAttribute("data-id")
      const matrix = path.getScreenCTM()
      if (!id || !matrix) throw new Error("Missing graph edge geometry")
      const [source, target] = id.split("->")
      const others = nodes.filter((node) => node.id !== source && node.id !== target)
      const length = path.getTotalLength()
      for (let distance = 0; distance < length; distance += 4) {
        const { x, y } = path.getPointAtLength(distance).matrixTransform(matrix)
        const hit = others.find(({ box }) => x > box.left && x < box.right && y > box.top && y < box.bottom)
        if (hit) {
          failures.push(`${id} crosses ${hit.id}`)
          break
        }
      }
    }
    return failures
  })
  expect(occluded).toEqual([])

  const pane = graph.locator(".react-flow")
  const paneBox = await pane.boundingBox()
  const canvasBox = await graph.locator(".graph-card-canvas").boundingBox()
  expect(paneBox?.height ?? 0).toBeGreaterThan(200)
  expect(canvasBox?.height ?? 0).toBeGreaterThan(200)
  /*
   * 82 nodes are wider than the card at React Flow's minZoom, so the fitted
   * view legitimately overflows — the human pans. What must hold is that
   * nodes land ON the canvas at all: with the zero-height pane, none did.
   */
  const painted = await graph.locator(".react-flow__node").evaluateAll((nodes, canvas) => {
    const box = canvas as { x: number; y: number; width: number; height: number }
    return nodes.filter((node) => {
      const rect = node.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 &&
        rect.right > box.x && rect.x < box.x + box.width &&
        rect.bottom > box.y && rect.y < box.y + box.height
    }).length
  }, canvasBox)
  expect(painted).toBeGreaterThan(0)
  await shoot(graph, "graph-card")

  /*
   * The detail drawer, through the focus command rather than a canvas click:
   * with 82 nodes fitted into the card, a given node's centre can sit under
   * the pane's own hit area, and the drawer is what this screenshot is for.
   */
  await command(page, "/target.graph //src:typeCheck")
  await expect(graph.locator("[data-testid=\"graph-drawer-//src:typeCheck\"]")).toBeVisible({ timeout: 30_000 })
  await expect(graph.locator(".graph-drawer-fact-name").first()).toBeVisible()
  await shoot(graph, "graph-card-drawer")

  // 2. The run history card, and 3. the replay timeline a row selects.
  await command(page, "/target.history")
  const history = card(page, "run-history")
  await expect(history).toBeVisible({ timeout: 30_000 })
  await expect(history.locator("[data-run-row]").first()).toBeVisible()
  await shoot(history, "run-history-card")

  await history.locator("[data-run-row] .run-history-select").first().click()
  const timeline = card(page, "run-timeline")
  await expect(timeline).toBeVisible({ timeout: 30_000 })
  await expect(timeline.locator("[data-timeline-row]").first()).toBeVisible()
  await shoot(timeline, "run-timeline-card")

  // The scrubber is the time-travel affordance; it moves both cards.
  const scrubber = timeline.locator("[data-testid^=\"run-timeline-scrubber-\"]")
  await expect(scrubber).toBeVisible()

  // 4. Affected, and 5. the CI matrix.
  await command(page, "/target.affected")
  const affected = card(page, "affected")
  await expect(affected).toBeVisible({ timeout: 30_000 })
  await shoot(affected, "affected-card")

  await command(page, "/target.ci")
  const ci = card(page, "ci-matrix")
  await expect(ci).toBeVisible({ timeout: 30_000 })
  await shoot(ci, "ci-matrix-card")
})

test("graph filters refit visible nodes and keep the viewport on focus and replay", async ({ page }) => {
  // The force capture lacks private nodes and critical deps edges. Exercise the
  // same app routes with enough helpers to push a filtered row off the old view.
  const repoId = "graph-test"
  const root = "//:match"
  const dependency = "//:matchInput"
  const nodes = [
    root,
    dependency,
    ...Array.from({ length: 32 }, (_, i) => `//:other${i}`),
    ...Array.from({ length: 32 }, (_, i) => `//:matchPrivate${i}`)
  ].map((label) => ({
    label, name: label.slice(3), package: "//", kinds: [], rule: "Shell.Test", private: label.includes("Private")
  }))
  const edges = [{ from: root, to: dependency, kind: "deps" }]
  await page.route("**/api/targets/graph", (route) =>
    route.fulfill({ json: { repoId, nodes, edges, generatedAt: new Date(0).toISOString(), durationMs: 0, warnings: [] } })
  )
  const run = { runId: "test-run", repoId, label: root, status: "done", startedAt: 0, endedAt: 2 }
  const summary = {
    total: 2, hit: 0, ran: 2, failed: 0, skipped: 0, durationMs: 2, ok: true, criticalPath: [dependency, root]
  }
  await page.route("**/api/targets/runs/replay", (route) =>
    route.fulfill({ json: { run, events: [{ type: "summary", at: 2, summary }] } })
  )

  await page.goto("/")
  await command(page, `/target.graph ${repoId}`)
  const graph = card(page, "graph")
  const search = graph.getByRole("searchbox")
  const privateNodes = graph.getByRole("checkbox", { name: "Private nodes" })
  const match = graph.locator(`[data-label="${root}"]`)
  const edge = graph.locator(".react-flow__edge-path")
  await expect(edge).toHaveCSS("stroke-width", "1px")
  const view = graph.locator(".react-flow__viewport")
  const transform = () => view.evaluate((node) => getComputedStyle(node).transform)

  await search.fill("match")
  await expect(graph.locator(".graph-node")).toHaveCount(2)
  await expect(match).toBeInViewport({ ratio: 0.95 })
  const fitted = await transform()
  await privateNodes.check()
  await expect(graph.locator(".graph-node")).toHaveCount(34)
  await expect.poll(transform).not.toBe(fitted)
  await privateNodes.uncheck()
  await expect(view).toHaveCSS("transform", fitted)
  await expect(match).toBeInViewport({ ratio: 0.95 })

  await graph.locator(".react-flow__controls-zoomout").click()
  await expect.poll(transform).not.toBe(fitted)
  const zoomed = await transform()
  await search.fill("MATCH ")
  await expect(view).toHaveCSS("transform", zoomed)
  await match.click()
  await expect(match).toHaveAttribute("data-focus", "root")
  await expect(view).toHaveCSS("transform", zoomed)
  await command(page, `/target.runs.select ${repoId} ${run.runId}`)
  await expect(match).toHaveAttribute("data-critical", "true")
  await expect(edge).toHaveCSS("stroke-width", "3px")
  await expect(view).toHaveCSS("transform", zoomed)
})
