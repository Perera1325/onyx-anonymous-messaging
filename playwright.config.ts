import { defineConfig } from '@playwright/test';

/**
 * Browser smoke tests run against the built production server (npm run build first).
 * Set CHROME_PATH to use a system Chrome/Chromium instead of a Playwright-managed browser
 * (CI installs Playwright's Chromium: `npx playwright install --with-deps chromium`).
 */
const PORT = 3100;
// Optional: run the same tests against an already running deployment, e.g. a Tor onion service
//   E2E_BASE_URL=http://<address>.onion E2E_SOCKS=127.0.0.1:9050 npx playwright test
const EXTERNAL = process.env['E2E_BASE_URL'];
const SOCKS = process.env['E2E_SOCKS'];
const launchArgs = [
  ...(process.env['CHROME_PATH'] ? ['--no-sandbox'] : []),
  ...(SOCKS ? [`--proxy-server=socks5://${SOCKS}`] : []),
];
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: EXTERNAL ? 240_000 : 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: EXTERNAL ?? `http://127.0.0.1:${PORT}`,
    launchOptions: {
      ...(process.env['CHROME_PATH'] ? { executablePath: process.env['CHROME_PATH'] } : {}),
      args: launchArgs,
    },
  },
  webServer: EXTERNAL
    ? undefined
    : {
        command: 'node dist/server/main.js',
        url: `http://127.0.0.1:${PORT}/healthz`,
        reuseExistingServer: false,
        env: { HOST: '127.0.0.1', PORT: String(PORT), LOG_LEVEL: 'silent' },
      },
});
