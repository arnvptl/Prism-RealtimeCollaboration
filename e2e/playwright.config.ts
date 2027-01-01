import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright config for the chaos / e2e specs.
 *
 * The tests assume the Docker Compose stack is already running and reachable at
 * E2E_BASE_URL (default http://localhost:8080). There is intentionally no
 * `webServer` block: the stack (NGINX + 2 WS gateways + Redis + Postgres + MinIO)
 * is started separately, e.g. `docker compose up -d --build`.
 *
 * Run from the repo root:
 *   pnpm exec playwright test --config e2e/playwright.config.ts
 *
 * Relative paths below resolve from this `e2e/` directory.
 */
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:8080';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  outputDir: '../test-results',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [['list'], ['html', { outputFolder: '../playwright-report', open: 'never' as const }]]
    : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
