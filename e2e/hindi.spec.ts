import { expect, test, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';

// v1.1-m to v1.1-o Hindi (APP_EXTRA_LOCALES=hi comes from scripts/e2e-server.cjs). The language comes from the cookie and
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

test('the daily screens are in Hindi', async ({ page }) => {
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
});

test('the store, analytics and billing screens are in Hindi (v1.1-o)', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await inHindi(page);

  for (const [path, heading] of [['/commerce/orders', 'ऑर्डर'], ['/analytics', 'एनालिटिक्स'], ['/settings?tab=plan', 'प्लान और बिलिंग']] as const) {
    await page.goto(path);
    await settled(page);
    await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
    await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible();
    await noKeyPaths(page);
  }
});

test('campaigns and the new-campaign wizard are in Hindi', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await inHindi(page);

  await page.goto('/broadcasts');
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
  await expect(page.getByRole('button', { name: 'कैंपेन जोड़ें' }).first()).toBeVisible();
  await noKeyPaths(page);

  await page.goto('/broadcasts/new');
  await settled(page);
  await expect(page.getByRole('heading', { name: 'कैंपेन जोड़ें' })).toBeVisible();
  const steps = page.locator('[data-support-area="campaigns.new-broadcast.steps"]');
  for (const title of ['टेम्पलेट', 'ऑडियंस', 'पर्सनलाइज़ करें', 'भेजें']) await expect(steps.getByText(title, { exact: true })).toBeVisible();
  await noKeyPaths(page);
});

test('automation is in Hindi and the starter flows, which customers receive, stay in English', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await inHindi(page);

  await page.goto('/automation?channel=whatsapp');
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
  await noKeyPaths(page);
  await page.getByRole('button', { name: 'ऑटोमेशन जोड़ें' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: /शुरू से बनाएँ/ })).toBeVisible();
  await noKeyPaths(page);
  await dialog.getByLabel('टेम्पलेट खोजें').fill('welcome menu');
  await expect(dialog.getByRole('button', { name: 'इसे इस्तेमाल करें: Welcome menu', exact: true })).toBeVisible();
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

test('choosing Hindi sends it, and a rename leaves the stored workspace language alone', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.owner);
  const save = page.getByRole('button', { name: 'Save', exact: true });

  // Both endpoints are answered here, so nothing is stored for the shared test user or workspace.
  const locale = { language: null as string | null, workspace_language: null, effective: 'en', changed: false, available: AVAILABLE };
  const localeBodies: unknown[] = [];
  await page.route('**/api/account/locale', (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      localeBodies.push(body);
      locale.language = body.language;
    }
    return route.fulfill({ json: locale });
  });
  const workspace = { name: 'Hindi Test', default_language: null as string | null, slug: 'hindi-test' };
  const workspaceBodies: Record<string, unknown>[] = [];
  await page.route('**/api/account/workspace', (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      workspaceBodies.push(body);
      Object.assign(workspace, body);
    }
    return route.fulfill({ json: { workspace, can_edit: true, languages: AVAILABLE } });
  });

  await page.goto('/settings?tab=profile');
  await settled(page);
  await page.locator('#profile-language').click();
  await page.getByRole('option', { name: 'Hindi (हिन्दी)' }).click();
  await save.click();
  await expect(save).toHaveCount(0);
  expect(localeBodies).toEqual([{ language: 'hi' }]);

  await page.goto('/settings?tab=workspace');
  await settled(page);
  await page.locator('#workspace-language').click();
  await page.getByRole('option', { name: 'Hindi (हिन्दी)' }).click();
  await save.click();
  await expect(save).toHaveCount(0);
  expect(workspaceBodies).toEqual([{ name: 'Hindi Test', default_language: 'hi' }]);

  // A language the deployment stopped offering reads as null here; a rename must not write that null back.
  await page.locator('#workspace-name').fill('Hindi Test 2');
  await save.click();
  await expect(save).toHaveCount(0);
  expect(workspaceBodies[1]).toMatchObject({ name: 'Hindi Test 2' });
  expect(workspaceBodies[1]).not.toHaveProperty('default_language');
});
