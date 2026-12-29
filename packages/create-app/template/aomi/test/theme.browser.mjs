import assert from "node:assert/strict"
import { test } from "node:test"
import { chromium } from "playwright"
import { aomiBrand } from "../src/brand.ts"

function luminance(rgb) {
  const channels = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(rgb)
  assert.ok(channels, `Expected an opaque color, got ${rgb}`)
  const [r, g, b] = channels.slice(1).map((value) => {
    const c = Number(value) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function checkContrast(label, foreground, background, minimum = 4.5) {
  const a = luminance(foreground)
  const b = luminance(background)
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  assert.ok(ratio >= minimum, `${label} contrast is ${ratio.toFixed(2)}:1`)
}

for (const colorScheme of ["dark", "light"]) {
  test(`Build keeps the light theme and visible keyboard focus with a ${colorScheme} OS`, async (t) => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ colorScheme })
    await page.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ contentType: "text/css", body: "" }))
    await page.route("**/api/session", (route) => route.fulfill({ json: { sessions: [] } }))
    const response = await page.goto("http://127.0.0.1:5173/build")
    assert.match(await response.text(), /<html\b[^>]*data-theme="light"/)
    await page.getByRole("searchbox", { name: "Search" }).waitFor()
    const colors = await page.evaluate(() => {
      const style = (selector, pseudo) => getComputedStyle(document.querySelector(selector), pseudo)
      const active = style(".aomi-nav-item[aria-current=page]")
      const search = style(".aomi-search")
      const card = style(".aomi-template-card-surface")
      return {
        scheme: style("html").colorScheme,
        surface: style("html").getPropertyValue("--surface").trim(),
        active: [active.color, active.backgroundColor],
        group: [style(".aomi-nav-group-label").color, style(".aomi-sidebar").backgroundColor],
        card: [card.color, card.backgroundColor],
        search: [search.color, search.backgroundColor],
        placeholder: style(".aomi-search", "::placeholder").color,
        border: search.borderTopColor
      }
    })
    assert.equal(colors.scheme, aomiBrand.theme)
    assert.equal(colors.surface, aomiBrand.tokens.surfaceRaised)
    assert.deepEqual(colors.search, colors.card)
    assert.equal(colors.search[1], "rgb(255, 255, 255)")
    for (const role of ["active", "group", "card", "search"]) checkContrast(role, ...colors[role])
    checkContrast("Search placeholder", colors.placeholder, colors.search[1])
    checkContrast("Search border", colors.border, colors.search[1], 3)

    await page.emulateMedia({ forcedColors: "active" })
    await page.locator(".aomi-nav-item").last().focus()
    for (const selector of [".aomi-search", ".sui-chat-composer-input"]) {
      const field = page.locator(selector)
      for (let i = 0; i < 5; i++) {
        await page.keyboard.press("Tab")
        if (await field.evaluate((el) => el.matches(":focus-visible"))) break
      }
      const ring = await field.evaluate((el) => {
        const style = getComputedStyle(el)
        return [el.matches(":focus-visible"), style.outlineStyle, style.outlineWidth]
      })
      assert.deepEqual(ring, [true, "solid", "2px"], selector)
      await page.keyboard.type("agent")
      assert.equal(await field.inputValue(), "agent")
    }
  })
}
