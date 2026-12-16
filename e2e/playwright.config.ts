// SPDX-License-Identifier: Apache-2.0
// The panel in a real browser. Run `pnpm build` first (the specs start the built CLI), then `pnpm e2e`. It is not part of
// `pnpm test` (docs/dev/testing.md). Chromium always; `LB_E2E_BROWSERS=all` adds Firefox and WebKit for the smoke spec.
// One worker: the specs of a worker share one throwaway server, started by the fixtures in `fixtures.ts`.
import { defineConfig, devices } from '@playwright/test';

const all = process.env['LB_E2E_BROWSERS'] === 'all';

export default defineConfig({
  testDir: './specs',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: { actionTimeout: 10_000, navigationTimeout: 20_000, trace: 'retain-on-failure' },
  outputDir: '../test-results',
  reporter: process.env['CI']
    ? [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }]]
    : [['list']],
  projects: [
    // The screenshots are taken in this one: 1280 x 800, light, no animation, so they are the same on every machine.
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
    },
    ...(all
      ? [
          { name: 'firefox', testMatch: 'smoke.spec.ts', use: { ...devices['Desktop Firefox'] } },
          { name: 'webkit', testMatch: 'smoke.spec.ts', use: { ...devices['Desktop Safari'] } },
        ]
      : []),
  ],
});
