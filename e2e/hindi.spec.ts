import { expect, test, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';

// v1.1-m Hindi, part 1 (APP_EXTRA_LOCALES=hi comes from scripts/e2e-server.cjs). The language comes from the cookie and
// the locale answer is stubbed, so the shared test user's stored choice never changes.

const AVAILABLE = ['en', 'es', 'ko', 'pt', 'hi'];
/** A heading that is a message path ("Inbox.title") instead of text. */
const KEY_PATH = /^[A-Z][A-Za-z]+\.[a-zA-Z]/;

async function inHindi(page: Page) {
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'hi', workspace_language: null, effective: 'hi', changed: false, available: AVAILABLE },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'hi', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);
}

async function noKeyPaths(page: Page) {
  for (const heading of await page.getByRole('heading').allInnerTexts()) expect(heading).not.toMatch(KEY_PATH);
}

test('the daily screens are in Hindi and the rest falls back to English', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await inHindi(page);

  await page.goto('/inbox');
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
  await expect(page.getByRole('link', { name: /इनबॉक्स/ }).first()).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(/Devanagari/i);
  await noKeyPaths(page);

  await page.goto('/contacts');
  await settled(page);
  await expect(page.getByRole('heading', { name: 'संपर्क' }).first()).toBeVisible();
  await noKeyPaths(page);

  // Not translated yet (v1.1-o): English, not key paths.
  await page.goto('/commerce/orders');
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
  await expect(page.getByRole('heading', { name: 'Orders' }).first()).toBeVisible();
  await noKeyPaths(page);
});

test('both language menus offer Hindi', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.owner);
  for (const [tab, trigger] of [['profile', '#profile-language'], ['workspace', '#workspace-language']] as const) {
    await page.goto(`/settings?tab=${tab}`);
    await settled(page);
    await page.locator(trigger).click();
    await expect(page.getByRole('option', { name: 'Hindi (हिन्दी)' })).toBeVisible();
    await page.keyboard.press('Escape');
  }
});
