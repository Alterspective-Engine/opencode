import { defineConfig, devices } from "@playwright/test"

const active = process.env.OPENCODE_LIVE_CONTINUITY_RUN === "1"

export default defineConfig({
  testDir: ".",
  testMatch: "live-continuity.spec.ts",
  timeout: 270_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  repeatEach: 1,
  reporter: "line",
  outputDir: process.env.OPENCODE_LIVE_OUTPUT ?? "../../test-results",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: active ? process.env.OPENCODE_LIVE_WEB_URL : undefined,
    actionTimeout: 35_000,
    navigationTimeout: 60_000,
    serviceWorkers: "block",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
})
