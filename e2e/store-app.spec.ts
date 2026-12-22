import { expect, test, type Browser, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';

// The Android app from Google Play (integrations/android) shows this site; no Bodhinox plan may be sold in
// it (src/lib/pwa/store-app.ts). The app is imitated by its start address on an Android browser.

const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36';

async function androidPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ userAgent: ANDROID, viewport: { width: 412, height: 915 } });
  return context.newPage();
}

/** The workspace's plan as the browser sees it, without the public API. */
async function lockApi(page: Page) {
  await page.route('**/api/account/plan*', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const plan = body.plan ?? body;
    if (plan?.features) plan.features.api_access = false;
    await route.fulfill({ response, json: body });
  });
}

const planLinks = (page: Page) => page.locator('a[href^="/settings?tab=plan"]:visible, a[href^="/pricing"]:visible');

test('inside the Android app no plan can be bought, on any page and after signing in', async ({ browser }) => {
  test.setTimeout(240_000);
  const page = await androidPage(browser);
  const payment: string[] = [];
  page.on('request', (request) => { if (/razorpay/.test(request.url())) payment.push(request.url()); });

  // Signed out, the start address leads to the sign-in page. The tab remembers the app afterwards.
  await page.goto('/pricing?source=twa');
  await expect(page.locator('html')).toHaveAttribute('data-store-app', '1');
  await expect(page.getByText('Plans and billing cannot be changed in the Android app.')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toBeHidden();
  await expect(planLinks(page)).toHaveCount(0);
  await expect(page.locator('a[href*="www.bodhinoxconnect.in"]:visible')).toHaveCount(0);
  await page.goto('/help');
  await expect(page.locator('section#ai')).toBeVisible();
  await expect(page.locator('section#billing')).toBeHidden();
  await page.goto('/');
  await expect(planLinks(page)).toHaveCount(0);

  await login(page, fixtures().users.owner);
  await expect(page.locator('html')).toHaveAttribute('data-store-app', '1');
  await lockApi(page);
  await page.goto('/settings?tab=plan');
  await settled(page);
  await expect(page.getByTestId('plan-name')).toBeVisible();
  await expect(page.getByTestId('usage-meters')).toBeVisible();
  await expect(page.getByTestId('plan-upgrade-hint')).toHaveText('Plans and billing cannot be changed in the Android app.');
  await expect(page.locator('main')).not.toContainText(/upgrade|subscribe|add-on|₹/i);

  await page.goto('/settings?tab=privacy');
  const links = page.getByTestId('privacy-links');
  for (const path of ['/privacy', '/terms', '/data-deletion', '/contact']) await expect(links.locator(`a[href="${path}"]`)).toBeVisible();

  await page.goto('/settings?tab=api');
  await settled(page);
  const lock = page.getByTestId('feature-locked');
  await expect(lock).toContainText('Not included in your current plan.');
  await expect(lock.locator('a:visible')).toHaveCount(0);
  await expect(planLinks(page)).toHaveCount(0);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-store-app', '1');
  expect(payment).toEqual([]);
  await page.context().close();
});

test('in Chrome on the same phone everything is as before', async ({ browser }) => {
  test.setTimeout(180_000);
  const page = await androidPage(browser);
  await page.goto('/pricing');
  await expect(page.locator('html')).not.toHaveAttribute('data-store-app', '1');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText('Plans and billing cannot be changed in the Android app.')).toBeHidden();
  await expect(planLinks(page).first()).toBeVisible();

  await login(page, fixtures().users.owner);
  await lockApi(page);
  await page.goto('/settings?tab=api');
  await settled(page);
  const lock = page.getByTestId('feature-locked');
  await expect(lock).toContainText('Upgrade your plan to use it.');
  await expect(lock.getByRole('link')).toBeVisible();
  await page.goto('/settings?tab=plan');
  await settled(page);
  await expect(page.getByTestId('plan-upgrade-hint')).not.toHaveText(/Android app/);
  await page.context().close();
});

test('the site names the Android app and its signing keys, to anyone, without a redirect', async ({ request }) => {
  // Android and Chrome read this file without a session; a wrong or redirected answer brings the address bar back.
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
