import { expect, test } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';

// v1.1-j installable web app (PWA_INSTALL_ENABLED=true comes from scripts/e2e-server.cjs). The chat is
// seeded straight into the test database; WhatsApp is never contacted.

// Blocked for every other spec, see playwright.config.ts.
test.use({ serviceWorkers: 'allow' });

let conversationId = '';

test.beforeAll(async () => {
  const { accountA, users, runId } = fixtures();
  const db = await testDatabase();
  try {
    const contact = (await db.query<{ id: string }>(
      'INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
      [accountA, users.owner.id, `Installed app ${runId}`, `1417${String(Date.now()).slice(-7)}`],
    )).rows[0].id;
    conversationId = (await db.query<{ id: string }>(
      `INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at)
       VALUES($1,$2,$3,'open','Hello from the phone',NOW()) RETURNING id`,
      [accountA, users.owner.id, contact],
    )).rows[0].id;
    await db.query(
      `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
       VALUES($1,$2,'customer','text','Hello from the phone')`,
      [accountA, conversationId],
    );
  } finally {
    await db.end();
  }
});

test('the site names the Android app and its signing keys, to anyone, without a redirect', async ({ request }) => {
  // Android reads this file without a session, and does not follow a redirect, before it opens our links in the app.
  const response = await request.get('/.well-known/assetlinks.json', { maxRedirects: 0 });
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('application/json');
  const links = await response.json();
  expect(links).toHaveLength(1);
  expect(links[0].relation).toEqual(['delegate_permission/common.handle_all_urls']);
  expect(links[0].target).toMatchObject({ namespace: 'android_app', package_name: 'in.bodhinoxconnect.app' });
  expect(links[0].target.sha256_cert_fingerprints.length).toBeGreaterThan(0);
  for (const print of links[0].target.sha256_cert_fingerprints) expect(print).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
});

test('the manifest and its icons are public, and signed-out pages do not offer the app', async ({ page, request }) => {
  const response = await request.get('/manifest.webmanifest');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('application/manifest+json');
  expect(response.headers()['set-cookie']).toBeUndefined();
  const manifest = (await response.json()) as { icons: { src: string }[] };
  for (const { src } of [...manifest.icons, { src: '/brand/pwa/apple-touch-icon-180.png' }]) {
    const icon = await request.get(src);
    expect(icon.status(), src).toBe(200);
    expect(icon.headers()['content-type']).toBe('image/png');
  }
  for (const path of ['/login', '/pricing']) {
    await page.goto(path);
    await expect(page.locator('link[rel="manifest"]'), path).toHaveCount(0);
  }
});

test('signed in: installable, with an offline page and nothing else answered by the worker', async ({ page, context }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.owner);
  await page.goto('/inbox');
  await settled(page);

  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest?lang=en');
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/brand/pwa/apple-touch-icon-180.png');
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute('content', 'yes');
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /viewport-fit=cover/);
  // The root layout's own tags are still there.
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#f8f7f4');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/icon.png');
  expect((await page.request.get('/icon.png')).headers()['content-type']).toBe('image/png');
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);

  const scriptUrl = await page.evaluate(async () => (await navigator.serviceWorker.ready).active?.scriptURL ?? '');
  expect(new URL(scriptUrl).searchParams.get('pwa')).toBe('1');
  // A page already loading while the worker took over is not claimed by it; the next load is.
  await page.reload();
  await settled(page);
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state)).toBe('activated');

  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = (await cdp.send('Page.getInstallabilityErrors')) as { installabilityErrors: { errorId: string }[] };
  expect(installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito')).toEqual([]);

  await context.setOffline(true);
  expect(await page.evaluate(() => fetch('/api/health').then(() => 'answered', () => 'failed'))).toBe('failed');
  await page.goto('/contacts').catch(() => undefined);
  await expect(page.getByRole('heading', { name: 'You are offline' })).toBeVisible();
  expect(await page.evaluate(() => caches.keys())).toEqual([]);
  await context.setOffline(false);
  await page.getByRole('link', { name: 'Try again' }).click();
  await expect(page.locator('.studio-shell')).toBeVisible();
  await expect(page).toHaveURL(/\/contacts/);
});

test('on a phone the install offer shows on the inbox, also when the browser offers before the page is ready', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixtures().users.owner);
  const banner = page.locator('[data-pwa-banner]');
  // Sent while the HTML is still being parsed, long before React runs; the browser sends it once.
  await page.addInitScript(() => {
    // Chromium's own event would hide a missed early one.
    window.addEventListener('beforeinstallprompt', (event) => { if (event.isTrusted) event.stopImmediatePropagation(); });
    new MutationObserver((_, observer) => {
      if (!document.querySelector('[data-pwa]')) return;
      observer.disconnect();
      window.dispatchEvent(Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: async () => { document.documentElement.dataset.prompted = 'yes'; },
        userChoice: Promise.resolve({ outcome: 'dismissed' }),
      }));
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/contacts');
  await settled(page);
  await expect(banner).toHaveCount(0);

  await page.goto('/inbox');
  await expect(banner).toBeVisible();
  await banner.getByRole('button', { name: 'Install' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-prompted', 'yes');
  await expect(banner).toHaveCount(0);

  await page.reload();
  await banner.getByRole('button', { name: 'Not now' }).click();
  await expect(banner).toHaveCount(0);
  await page.reload();
  await settled(page);
  await expect(banner).toHaveCount(0);
});

test.describe('iPhone', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
  test('the offer opens the Add to Home Screen steps', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page, fixtures().users.owner);
    await page.goto('/inbox');
    await page.locator('[data-pwa-banner]').getByRole('button', { name: 'Install' }).click();
    await expect(page.getByRole('dialog').getByRole('listitem')).toHaveCount(3);
  });
});

test('on a phone the back gesture leaves an open chat for the list', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixtures().users.owner);
  await page.goto('/whatsapp/inbox');
  await settled(page);
  await page.getByText(`Installed app ${fixtures().runId}`).first().click();
  await expect(page.locator('[data-mobile-thread]')).toBeVisible();
  await page.goBack();
  await expect(page.locator('[data-mobile-thread]')).toHaveCount(0);
  await expect(page).toHaveURL(/\/whatsapp\/inbox$/);
  await expect(page.getByText(`Installed app ${fixtures().runId}`).first()).toBeVisible();

  // The arrow in the chat goes back to the same list.
  await page.getByText(`Installed app ${fixtures().runId}`).first().click();
  await page.locator('[data-mobile-thread]').getByRole('button', { name: 'Back to conversations' }).click();
  await expect(page.locator('[data-mobile-thread]')).toHaveCount(0);
  await expect(page).toHaveURL(/\/whatsapp\/inbox$/);
});
