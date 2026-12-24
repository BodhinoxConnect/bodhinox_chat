import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';

// Telugu, Malayalam and Bengali (APP_EXTRA_LOCALES comes from scripts/e2e-server.cjs). As in hindi.spec.ts the locale
// answer is stubbed, so nothing is stored for the shared test user. With QA_SHOTS=<folder> the screens are saved there.

const AVAILABLE = ['en', 'es', 'ko', 'pt', 'te', 'ml', 'bn', 'de'];
const KEY_PATH = /^[A-Z][A-Za-z]+\.[a-zA-Z]/;
type Texts = { Sidebar: { inbox: string }; Inbox: { conversationList: { searchPlaceholder: string } }; Contacts: { page: { addContactBtn: string } } };
const texts = (code: string): Texts => JSON.parse(readFileSync(path.join(__dirname, '..', 'messages', `${code}.json`), 'utf8'));

/** Answers the locale endpoint from memory; a saved language also sets the cookie, as the real route does. */
async function stubLocale(page: Page, language: string | null) {
  const state = { language, workspace_language: null, effective: language ?? 'en', changed: false, available: AVAILABLE };
  const setCookie = (value: string) => page.context().addCookies([{ name: 'bodhinox_locale', value, url: page.url(), httpOnly: true, sameSite: 'Lax' }]);
  if (language) await setCookie(language);
  await page.route('**/api/account/locale', async (route) => {
    if (route.request().method() === 'PUT') {
      state.language = route.request().postDataJSON().language;
      state.effective = state.language ?? 'en';
      await setCookie(state.effective);
    }
    await route.fulfill({ json: state });
  });
}

async function shot(page: Page, name: string) {
  if (process.env.QA_SHOTS) await page.screenshot({ path: path.join(process.env.QA_SHOTS, `${name}.png`), animations: 'disabled' });
}

test('choosing Telugu in Your profile turns the app to Telugu', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await stubLocale(page, null);

  await page.goto('/settings?tab=profile');
  await settled(page);
  await page.locator('#profile-language').click();
  await page.getByRole('option', { name: 'German (Deutsch)' }).click();
  await expect(page.getByText('Some screens are still in English in this language.')).toBeVisible();
  await page.locator('#profile-language').click();
  await page.getByRole('option', { name: 'Bengali (বাংলা)' }).click();
  await expect(page.getByText('Some screens are still in English in this language.')).toHaveCount(0);
  await page.locator('#profile-language').click();
  await page.getByRole('option', { name: 'Telugu (తెలుగు)' }).click();
  await expect(page.getByText('Some screens are still in English in this language.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();

  await expect(page.locator('html')).toHaveAttribute('lang', 'te');
  await expect(page.getByRole('link', { name: texts('te').Sidebar.inbox }).first()).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(/Telugu/i);
});

for (const [code, font] of [['te', /Telugu/i], ['ml', /Malayalam/i]] as const) {
  test(`the daily screens and a dialog fit in ${code}`, async ({ page }) => {
    test.setTimeout(240_000);
    await login(page, fixtures().users.owner);
    await settled(page);
    await stubLocale(page, code);
    for (const [name, url] of [['inbox', '/inbox'], ['settings', '/settings'], ['contacts', '/contacts']] as const) {
      await page.goto(url);
      await settled(page);
      if (name === 'inbox') await expect(page.getByPlaceholder(texts(code).Inbox.conversationList.searchPlaceholder)).toBeVisible();
      await expect(page.locator('main .animate-pulse')).toHaveCount(0);
      await expect(page.locator('html')).toHaveAttribute('lang', code);
      expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(font);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling').toBe(true);
      for (const heading of await page.getByRole('heading').allInnerTexts()) expect(heading).not.toMatch(KEY_PATH);
      await shot(page, `${code}-${name}`);
    }
    await page.getByRole('button', { name: texts(code).Contacts.page.addContactBtn }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await shot(page, `${code}-dialog`);
  });
}

test('Bengali shows Latin digits', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await stubLocale(page, 'bn');
  await page.goto('/settings?tab=workspace');
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'bn');
  // The line under the time zone shows the current date and time.
  const now = page.locator('xpath=//*[@id="workspace-timezone"]/../following-sibling::p');
  await expect(now).toHaveText(/\d{1,2}:\d{2}/);
  expect(await page.locator('body').innerText()).not.toMatch(/[\u09e6-\u09ef]/);
});
