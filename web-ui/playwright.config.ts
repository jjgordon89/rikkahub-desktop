import { defineConfig, devices } from "@playwright/test";

/**
 * Minimal Playwright config for the UI smoke scaffold.
 * Extend webServer/baseURL when the full SPA mock/boot fixture lands (see e2e/README.md).
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    trace: "on-first-retry",
    ...devices["Desktop Chrome"],
  },
});
