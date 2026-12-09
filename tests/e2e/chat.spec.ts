import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';

// Over Tor, circuits and rendezvous take far longer than on loopback.
const t = (ms: number): number => (process.env['E2E_BASE_URL'] ? ms * 10 : ms);

// The only host the page may talk to: the test server, or the onion service when E2E_BASE_URL is set.
const ownHost = (): string => new URL(process.env['E2E_BASE_URL'] ?? 'http://127.0.0.1').hostname;

// Chromium logs this notice for any plain-HTTP origin it does not treat as a secure context. That is
// true of .onion in stock Chromium (Tor Browser treats onion as secure); it is not an application error.
const BENIGN =
  /Cross-Origin-Opener-Policy header has been ignored, because the URL's origin was untrustworthy/;

async function open(
  browser: Browser,
  path = '/',
): Promise<{ ctx: BrowserContext; page: Page; errors: string[]; urls: string[] }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors: string[] = [];
  const urls: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !BENIGN.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => urls.push(r.url()));
  await page.goto(path);
  await expect(page.locator('#conn')).toHaveText('Connected', { timeout: t(15_000) });
  return { ctx, page, errors, urls };
}

test('start screen loads under the strict CSP with no errors and no external requests', async ({
  browser,
}) => {
  const { ctx, page, errors, urls } = await open(browser);
  await expect(page.getByRole('heading', { name: 'ONYX' })).toBeVisible();
  await expect(page.locator('#start')).toBeVisible();
  expect(errors).toEqual([]);
  for (const u of urls) expect(new URL(u).hostname).toBe(ownHost());
  await ctx.close();
});

test('private chat end to end: fragment removed from the URL, text rendered inertly, secrets never requested', async ({
  browser,
}) => {
  const a = await open(browser);
  await a.page.click('#create-private');
  // The link is produced asynchronously (key derivation + server round trip): wait for it.
  await expect(a.page.locator('#invite-link')).toHaveValue(/#join=[A-Za-z0-9_-]{43}$/, {
    timeout: t(15_000),
  });
  const link = await a.page.inputValue('#invite-link');
  expect(link).toMatch(/#join=[A-Za-z0-9_-]{43}$/);

  const b = await open(browser, new URL(link).pathname + new URL(link).hash);
  // The secret must be gone from the address bar and history immediately.
  expect(b.page.url()).not.toContain('join=');
  expect(await b.page.evaluate(() => location.hash)).toBe('');
  await b.page.click('#accept-invite');

  await expect(a.page.locator('#room-status')).toContainText('Secure channel established', {
    timeout: t(15_000),
  });
  await expect(b.page.locator('#room-status')).toContainText('Secure channel established', {
    timeout: t(15_000),
  });
  expect(await a.page.textContent('#verification')).toBe(await b.page.textContent('#verification'));

  const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
  await a.page.fill('#text-input', payload);
  await a.page.press('#text-input', 'Enter');
  await expect(b.page.locator('#log li .body')).toHaveText(payload, { timeout: t(15_000) });
  expect(
    await b.page.evaluate(() => (window as unknown as { __xss?: number }).__xss),
  ).toBeUndefined();
  expect(await b.page.locator('#log img, #log script').count()).toBe(0);

  await b.page.fill('#text-input', 'reply ✓');
  await b.page.click('#send');
  await expect(a.page.locator('#log li.other .body')).toHaveText('reply ✓', { timeout: t(15_000) });

  for (const side of [a, b]) {
    expect(side.errors).toEqual([]);
    expect(side.urls.some((u) => u.includes('join='))).toBe(false); // fragments are never sent
  }
  await a.ctx.close();
  await b.ctx.close();
});

test('public room: create, list, join and exchange an encrypted message', async ({ browser }) => {
  // Unique title: parallel runs share one server and its public room list.
  const title = `E2E room ${Math.random().toString(36).slice(2, 10)}`;
  const a = await open(browser);
  await a.page.fill('#title-input', title);
  await a.page.click('#create-public-form button[type=submit]');
  await expect(a.page.locator('#room-status')).toContainText('Group key active', {
    timeout: t(15_000),
  });

  const b = await open(browser);
  await b.page.click('#refresh-public');
  const row = b.page.locator('#public-list li', { hasText: title });
  await expect(row).toBeVisible({ timeout: t(15_000) });
  await row.locator('button').click();
  // Report the visible error text if the join fails, instead of a bare locator timeout.
  await expect
    .poll(
      () =>
        b.page.evaluate(
          () =>
            document.getElementById('room-status')?.textContent ||
            `ERROR: ${document.getElementById('error')?.textContent ?? ''}`.replace(
              /^ERROR: $/,
              '',
            ),
        ),
      { timeout: t(15_000) },
    )
    .toContain('Group key active');
  await expect(a.page.locator('#member-count')).toHaveText('2', { timeout: t(15_000) });

  await b.page.fill('#text-input', 'hello public');
  await b.page.press('#text-input', 'Enter');
  await expect(a.page.locator('#log li .body')).toHaveText('hello public', { timeout: t(15_000) });

  await a.page.click('#leave');
  await expect(a.page.locator('#start')).toBeVisible({ timeout: t(15_000) });
  await a.ctx.close();
  await b.ctx.close();
});
