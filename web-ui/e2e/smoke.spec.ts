/**
 * Playwright UI smoke scaffold.
 *
 * Full chat-send + settings-save browser coverage needs a shared mock/boot fixture
 * (see e2e/README.md). Until that lands, this file keeps the package script / CI hook
 * green with a trivial page assertion so the harness can be extended without inventing
 * a new layout later.
 */
import { expect, test } from "@playwright/test";

test.describe("ui smoke scaffold", () => {
  test("playwright harness is wired", async ({ page }) => {
    await page.setContent("<main><h1>Rikkahub UI smoke scaffold</h1></main>");
    await expect(page.getByRole("heading", { name: "Rikkahub UI smoke scaffold" })).toBeVisible();
  });
});
