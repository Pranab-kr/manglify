import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  use: {
    baseURL: "http://127.0.0.1:3100",
    trace: "retain-on-failure",
    acceptDownloads: true,
  },
  projects: [
    {
      name: process.env.MANGLIFY_PLAYWRIGHT_CHANNEL || "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(process.env.MANGLIFY_PLAYWRIGHT_CHANNEL
          ? { channel: process.env.MANGLIFY_PLAYWRIGHT_CHANNEL }
          : {}),
      },
    },
  ],
  webServer: {
    command: "pnpm exec next start --hostname 127.0.0.1 --port 3100",
    url: "http://127.0.0.1:3100",
    reuseExistingServer: !process.env.CI,
    timeout: 45_000,
  },
});
