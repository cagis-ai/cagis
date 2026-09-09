import { defineConfig, devices } from "@playwright/test";

// End-to-end UI tests for the CAGIS web app. Playwright boots the real Next.js app (webServer below)
// and drives it in a real browser — the same thing a user does. Pair with the API integration harness
// (platform/apps/api/test/integration) for full-stack coverage; these specs cover the client behaviour
// (rendering, form state, client-side guards) that unit tests of React components can't prove end-to-end.
//
// Run: from platform/apps/web →  npm run test:e2e   (first time: npx playwright install chromium)
const PORT = Number(process.env.WEB_PORT) || 8090;
const BASE = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.spec\.ts/,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI, // a stray test.only fails the CI build instead of silently skipping the rest
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: BASE,
    trace: "on-first-retry", // capture a full trace only when a test flakes — cheap locally, gold in CI
    // Point the app at a non-existent API by default so the login spec's "server unreachable" path is
    // deterministic. Individual specs that need a live API override NEXT_PUBLIC_API_URL via the webServer.
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run dev",
    url: `${BASE}/login`,
    reuseExistingServer: !process.env.CI, // locally, attach to an already-running dev server
    timeout: 120_000,                     // first Next.js dev compile can be slow
    stdout: "pipe",
    stderr: "pipe",
  },
});
