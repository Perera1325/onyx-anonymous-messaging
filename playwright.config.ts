import { defineConfig } from '@playwright/test';

/**
 * Browser smoke tests run against the built production server (npm run build first).
 * Set CHROME_PATH to use a system Chrome/Chromium instead of a Playwright-managed browser
 * (CI installs Playwright's Chromium: `npx playwright install --with-deps chromium`).
 */
const PORT = 3100;
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    launchOptions: process.env['CHROME_PATH']
      ? { executablePath: process.env['CHROME_PATH'], args: ['--no-sandbox'] }
      : {},
  },
  webServer: {
    command: 'node dist/server/main.js',
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: false,
    env: { HOST: '127.0.0.1', PORT: String(PORT), LOG_LEVEL: 'silent' },
  },
});
