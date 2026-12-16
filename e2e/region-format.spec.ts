import { expect, test, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';

// v1.1-q region formats and German (REGION_FORMAT_ENABLED and APP_EXTRA_LOCALES come from scripts/e2e-server.cjs). The
// region and language come from cookies and the locale answer is stubbed, so the shared test user's choices never change.

const REGIONS = ['en-IN', 'en-US', 'de-DE'];
/** A heading that is a message path ("Inbox.title") instead of text. */
const KEY_PATH = /^[A-Z][A-Za-z]+\.[a-zA-Z]/;

async function stubLocale(page: Page, own: Record<string, unknown>) {
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: {
      language: null, workspace_language: null, effective: 'en', changed: false, available: ['en', 'es', 'ko', 'pt', 'hi', 'de', 'fr', 'zh'],
      region_format: null, workspace_region_format: null, effective_region: null, region_changed: false, regions: REGIONS, ...own,
    },
  }));
}

test('a region changes the formats without hydration errors', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await stubLocale(page, { region_format: 'en-IN', effective_region: 'en-IN' });
  await page.context().addCookies([{ name: 'bodhinox_region', value: 'en-IN', url: page.url(), sameSite: 'Lax' }]);
  const hydration: string[] = [];
  const note = (text: string) => { if (/hydrat|did not match|Minified React error #(418|423|425)/i.test(text)) hydration.push(text); };
  page.on('console', (message) => { if (message.type() === 'error') note(message.text()); });
  page.on('pageerror', (error) => note(error.message));

  await page.route('**/api/account/workspace', (route) => route.fulfill({
    json: { workspace: { name: 'Region Test', default_language: null, region_format: 'en-IN', slug: 'region-test' }, can_edit: true, languages: ['en', 'es'], regions: REGIONS },
  }));
  await page.goto('/settings?tab=workspace');
  await settled(page);
  await expect(page.locator('#workspace-region')).toContainText('India');
  await expect(page.getByText('12,34,567.89').first()).toBeVisible();

  for (const path of ['/inbox', '/dashboard']) {
    await page.goto(path);
    await settled(page);
  }
  expect(hydration).toEqual([]);
});

test('the daily screens are in German and the rest falls back to English', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await stubLocale(page, { language: 'de', effective: 'de' });
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'de', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);

  await page.goto('/inbox');
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.getByRole('link', { name: /Posteingang/ }).first()).toBeVisible();

  await page.goto('/commerce/orders');
  await settled(page);
  await expect(page.getByRole('heading', { name: 'Orders' }).first()).toBeVisible();
  for (const heading of await page.getByRole('heading').allInnerTexts()) expect(heading).not.toMatch(KEY_PATH);
});
