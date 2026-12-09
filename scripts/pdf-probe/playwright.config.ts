// Probe-local Playwright config for the Safari/iPad worker rendering probe
// (Task 9). The repo has no root Playwright config, so the gate keeps its
// harness next to the probe.
//
// The webServer serves the REPOSITORY ROOT so the pdfium-wasm package entry
// (packages/pdfium-wasm/js/index.mjs) resolves its relative pkg/ and
// vendor/ URLs exactly as production hosting will. Port 4719 avoids the
// app dev ports and parallel worktree servers.
//
// Run from the repo root:
//   npx playwright test --config=scripts/pdf-probe/playwright.config.ts --project=webkit
//   npx playwright test --config=scripts/pdf-probe/playwright.config.ts --project=chromium
import {defineConfig, devices} from 'playwright/test';

const PORT = 4719;
const baseURL = `http://localhost:${PORT}`;

export default defineConfig({
  // Defaults to the directory of this config file: scripts/pdf-probe.
  testDir: '.',
  // The render itself is async inside the page/worker; the waits are bounded
  // by the spec's own PROBE_RESULT_TIMEOUT.
  timeout: 120_000,
  expect: {timeout: 10_000},
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {baseURL},
  projects: [
    {name: 'chromium', use: {...devices['Desktop Chrome']}},
    // The gate engine: WebKit is what Safari and iPadOS run.
    {name: 'webkit', use: {...devices['Desktop Safari']}},
  ],
  webServer: {
    // webServer.cwd resolves against this config's directory, so '../..'
    // pins the command to the repository root regardless of invocation cwd.
    command: 'node scripts/pdf-probe/server.mjs',
    cwd: '../..',
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 15_000,
    stdout: 'ignore',
  },
});
