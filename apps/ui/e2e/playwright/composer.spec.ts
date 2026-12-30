import { expect, test } from "@playwright/test"

test.beforeEach(async ({ page }) => {
  await page.goto("/")
  await expect(page.getByTestId("composer-input")).toBeEnabled()
})

test("slash command names load the IBM Plex Mono semibold face", async ({ page }) => {
  await page.getByTestId("composer-input").press("/")
  const name = page.getByRole("listbox", { name: "Slash commands" }).locator(".slash-menu-name").first()
  await expect(name).toBeVisible()

  // Computed weight stays 600 even when the browser substitutes the 500 face.
  const faces = await name.evaluate(async (label) => {
    const { fontWeight, fontSize, fontFamily } = getComputedStyle(label)
    const loaded = await document.fonts.load(`${fontWeight} ${fontSize} ${fontFamily}`, label.textContent ?? "")
    return loaded.map(({ family, weight }) => ({ family, weight }))
  })
  expect(faces).toContainEqual({ family: "IBM Plex Mono", weight: "600" })
})

test("arrow keys keep the active slash command visible and typing focus in the editor", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 })
  const input = page.getByTestId("composer-input")
  const list = page.getByRole("listbox", { name: "Slash commands" })
  const options = list.getByRole("option")
  await input.press("/")
  await expect(list).toBeVisible()
  await expect(input).toHaveAttribute("aria-controls", await list.evaluate((node) => node.id))
  await expect(list.locator('[role="option"]:not([tabindex="-1"])')).toHaveCount(0)

  for (const [key, choice] of [["ArrowUp", options.last()], ["ArrowDown", options.first()]] as const) {
    await page.keyboard.press(key)
    await expect(input).toBeFocused()
    await expect(choice).toHaveAttribute("aria-selected", "true")
    await expect(choice).toBeInViewport({ ratio: 1 })
    await expect(input).toHaveAttribute("aria-activedescendant", await choice.evaluate((node) => node.id))
  }
})

test("Escape dismisses only the current slash query and the next one still accepts clicks", async ({ page }) => {
  const input = page.getByTestId("composer-input")
  const list = page.getByRole("listbox", { name: "Slash commands" })
  await input.press("/")
  await expect(list).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(list).toBeHidden()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue("/")
  await expect(input).not.toHaveAttribute("aria-activedescendant")
  await page.keyboard.press("Backspace")
  await expect(input).toHaveValue("")
  await page.keyboard.press("/")
  await expect(list).toBeVisible()
  await list.getByRole("option", { name: /^\/world\b/ }).click()
  await expect(input).toHaveValue("")
  await expect(list).toBeHidden()
})

for (const direction of ["Shift+Tab", "Tab"]) {
  test(`${direction} leaves slash choices without executing a command or losing the draft`, async ({ page }) => {
    const input = page.getByTestId("composer-input")
    const list = page.getByRole("listbox", { name: "Slash commands" })
    await input.press("/")
    await expect(list).toBeVisible()
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press(direction)
    await expect(list).toBeHidden()
    await expect(input).not.toBeFocused()
    if (direction === "Tab") {
      await expect(page.getByRole("button", { name: "Surfaces" })).toBeFocused()
      await page.keyboard.press("ArrowDown")
      await expect(page.getByRole("menu", { name: "Surfaces" })).toBeVisible()
      await expect(list).toBeHidden()
    }
    await page.keyboard.press("Escape")
    await expect(input).toHaveValue("/")
  })
}

test("Surfaces fits a narrow window and Escape restores the trigger", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  const trigger = page.getByRole("button", { name: "Surfaces" })
  const menu = page.getByRole("menu", { name: "Surfaces" })
  await trigger.press("ArrowDown")
  await expect(menu.getByRole("menuitem").first()).toBeFocused()
  await expect(menu).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.keyboard.press("Escape")
  await expect(menu).toBeHidden()
  await expect(trigger).toBeFocused()
})

test("clicking the editor dismisses Surfaces and accepts the next keystroke", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  const input = page.getByTestId("composer-input")
  const menu = page.getByRole("menu", { name: "Surfaces" })
  await page.getByRole("button", { name: "Surfaces" }).press("ArrowDown")
  await expect(menu.getByRole("menuitem").first()).toBeFocused()
  await input.click()
  await expect(menu).toBeHidden()
  await page.keyboard.press("x")
  await expect(input).toHaveValue("x")
  await expect(input).toBeFocused()
})
