import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

// Regression tests for the Tor-style failure "Join does nothing". Delay is injected on the WebSocket with a
// strict FIFO queue per direction (frames are never reordered), so a refresh takes a full round trip.
test.skip(!!process.env['E2E_BASE_URL'], 'adds its own delay; meant for the local server');

const ONE_WAY_MS = 600;

async function slowPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.routeWebSocket(/socket\.io/, (ws) => {
    const server = ws.connectToServer();
    const queue = (deliver: (m: string | Buffer) => void): ((m: string | Buffer) => void) => {
      let chain = Promise.resolve();
      return (m) => {
        const due = Date.now() + ONE_WAY_MS;
        chain = chain.then(async () => {
          const wait = due - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          deliver(m);
        });
      };
    };
    ws.onMessage(queue((m) => server.send(m)));
    server.onMessage(queue((m) => ws.send(m)));
  });
  await page.goto('/');
  await expect(page.locator('#conn')).toHaveText('Connected', { timeout: 20_000 });
  return page;
}

async function createPublic(page: Page, title: string): Promise<void> {
  await page.fill('#title-input', title);
  await page.click('#create-public-form button[type=submit]');
  await expect(page.locator('#room-status')).toContainText('Group key active', {
    timeout: 30_000,
  });
}

test('Join is not swallowed while a slow Refresh is still in flight', async ({ browser }) => {
  test.setTimeout(90_000);
  const title = `LAT ${Math.random().toString(36).slice(2, 8)}`;
  const a = await slowPage(browser);
  await createPublic(a, title);

  const b = await slowPage(browser);
  const row = b.locator('#public-list li', { hasText: title });
  await expect(row).toBeVisible({ timeout: 20_000 }); // listed by the initial refresh
  await b.click('#refresh-public'); // starts a request that needs ~1.2 s to come back ...
  await row.locator('button').click(); // ... and Join is clicked while it is still pending
  await expect(b.locator('#room-status')).toContainText('Group key active', { timeout: 40_000 });
  await expect(b.locator('#error')).toBeHidden();
});

test('a second action while one is in flight explains itself instead of doing nothing', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const title = `LAT ${Math.random().toString(36).slice(2, 8)}`;
  const a = await slowPage(browser);
  await createPublic(a, title);

  const b = await slowPage(browser);
  const row = b.locator('#public-list li', { hasText: title });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await b.fill('#title-input', `Own ${title}`);
  await b.click('#create-public-form button[type=submit]'); // first action, takes a round trip
  await row.locator('button').click(); // second action while the first is pending
  await expect(b.locator('#error')).toContainText('Still working on your previous request');
  await expect(b.locator('#room-status')).toContainText('Group key active', { timeout: 40_000 });
});
