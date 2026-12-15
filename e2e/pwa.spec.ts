import { expect, test } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';

// v1.1-j installable web app (PWA_INSTALL_ENABLED=true comes from scripts/e2e-server.cjs). The chat is
// seeded straight into the test database; WhatsApp is never contacted.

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

  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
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

test('on a phone the back gesture leaves an open chat for the list', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixtures().users.owner);
  await page.goto('/whatsapp/inbox');
  await settled(page);
  await page.getByText(`Installed app ${fixtures().runId}`).first().click();
  await expect(page.locator('[data-mobile-thread]')).toBeVisible();
  await page.goBack();
  await expect(page.locator('[data-mobile-thread]')).toHaveCount(0);
  await expect(page.getByText(`Installed app ${fixtures().runId}`).first()).toBeVisible();
});
