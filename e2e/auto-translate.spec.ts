import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';

// v3.4-c: incoming messages with their translation. AI_AUTO_TRANSLATE_ENABLED is on in scripts/e2e-server.cjs; no worker runs, so the
// translations are seeded and nothing is ever sent to an AI provider.
const t = en.InboxTranslations;
const s = en.AiStudio.autoTranslate;
const LONG = `https://example.com/${'orders-'.repeat(20)}`;
const SEEDED = [
  { text: 'मेरा ऑर्डर कहाँ है?', language: 'en', translation: 'Where is my order? <b>Please</b> check.' },
  { text: `Is this link right? ${LONG}`, language: 'ar', translation: `هل هذا الرابط صحيح؟ ${LONG}` },
  { text: 'ధన్యవాదాలు', language: 'en', translation: null },
];
let chat = '';
let messages: string[] = [];

test.beforeEach(async ({}, info) => {
  const { accountA, runId, users } = fixtures();
  const key = `${runId} ${info.retry} ${info.title.length}`;
  const db = await testDatabase();
  try {
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
    await db.query(`INSERT INTO ai_workspace_settings(account_id,translation_enabled) VALUES($1,true)
      ON CONFLICT (account_id) DO UPDATE SET translation_enabled=true,auto_translate_enabled=false,auto_translate_daily_limit=500`, [accountA]);
    const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)',
      [accountA, users.owner.id, `Translate ${key}`, `9177${String(Date.now()).slice(-8)}`]);
    chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,assigned_agent_id) VALUES($1,$2,$3,'open','hello',now(),$4)",
      [accountA, users.owner.id, contact, users.agent.id]);
    messages = [];
    for (const [index, { text, language, translation }] of SEEDED.entries()) {
      messages.push(await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text',$3,now() - $4 * interval '1 minute')",
        [accountA, chat, text, SEEDED.length - index]));
      await db.query('INSERT INTO message_translations(account_id,message_id,language,status,text) VALUES($1,$2,$3,$4,$5)',
        [accountA, messages[index], language, translation ? 'ready' : 'pending', translation]);
    }
  } finally {
    await db.end();
  }
});

const bubble = (page: Page, index: number) => page.locator(`[data-message-id="${messages[index]}"]`);
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** The dev server compiles the chat's routes on the first open. */
const openChat = async (page: Page) => {
  await page.goto(`/whatsapp/inbox?c=${chat}`);
  await expect(bubble(page, 0)).toContainText(SEEDED[0].text, { timeout: 60_000 });
};

test('the bubble shows both texts, and an agent hides one and changes the chat', async ({ page }) => {
  test.slow();
  await login(page, fixtures().users.agent);
  await openChat(page);
  const first = bubble(page, 0).locator('[data-translation="ready"]');
  await expect(first).toContainText(t.label, { timeout: 60_000 });
  const translated = first.locator('p[lang="en"]');
  await expect(translated).toHaveText(SEEDED[0].translation!);
  await expect(translated).toHaveAttribute('dir', 'ltr');
  await expect(bubble(page, 1).locator('p[lang="ar"]')).toHaveCSS('direction', 'rtl');
  await expect(bubble(page, 1).locator('[data-translation] a')).toHaveCount(0);
  await expect(bubble(page, 2)).toContainText(t.translating);

  await first.getByRole('button', { name: t.hide }).focus();
  await page.keyboard.press('Enter');
  await expect(translated).toBeHidden();
  await expect(bubble(page, 0)).toContainText(SEEDED[0].text);
  await first.getByRole('button', { name: t.show }).click();
  await expect(translated).toBeVisible();

  const choose = async (name: string, checked: string) => {
    await page.locator('[data-thread-more]').click();
    await page.locator('[data-thread-translate]').click();
    await expect(page.getByRole('menuitemradio', { name: checked })).toBeChecked();
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/api/conversations/${chat}/auto-translate`));
    await page.getByRole('menuitemradio', { name, exact: true }).click();
    expect((await saved).status()).toBe(200);
  };
  await settled(page);
  await choose(t.off, t.followOff);
  await expect(page.getByText(t.saved)).toBeVisible();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await openChat(page);
  await expect(bubble(page, 0)).toContainText(t.label);
  await settled(page);
  await choose(t.follow, t.off);
});

test('on a phone, right to left and in the dark, nothing runs out of the screen', async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixtures().users.agent);
  await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);
  await openChat(page);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const english = bubble(page, 0).locator('p[lang="en"]');
  await expect(english).toHaveCSS('direction', 'ltr', { timeout: 60_000 });
  const arabic = bubble(page, 1).locator('p[lang="ar"]');
  await expect(arabic).toHaveCSS('direction', 'rtl');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  const box = (await arabic.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  // A finger's width to press.
  expect((await bubble(page, 0).locator('[data-translation] button').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // The reader stays at the end though the translations came after the messages.
  await expect(bubble(page, 2)).toBeInViewport();
});

test('while the switch is off the chat asks once and shows only the original, and the settings have no trace of it', async ({ page }) => {
  test.slow();
  let asked = 0;
  await page.route('**/api/ai/translations?**', (route) => { asked += 1; return route.fulfill({ status: 404, json: { error: 'not_found' } }); });
  await page.route('**/api/ai/settings', async (route) => {
    const response = await route.fetch();
    const json = await response.json() as Record<string, unknown>;
    delete json.auto_translate;
    return route.fulfill({ response, json });
  });
  await login(page, fixtures().users.admin);
  await openChat(page);
  await expect.poll(() => asked).toBe(1);
  await settled(page);
  await page.waitForTimeout(4_000);
  expect(asked).toBe(1);
  await expect(page.locator('[data-translation]')).toHaveCount(0);
  await page.locator('[data-thread-more]').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.locator('[data-thread-translate]')).toHaveCount(0);
  await page.goto('/settings?tab=ai');
  await expect(page.getByRole('switch', { name: en.AiStudio.features.items.translate.name, exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(s.name)).toHaveCount(0);
});

test('an admin turns it on for the workspace and sets the daily number', async ({ page }) => {
  test.slow();
  await login(page, fixtures().users.admin);
  await page.goto('/settings?tab=ai');
  const toggle = page.getByRole('switch', { name: s.name });
  await expect(toggle).toBeVisible({ timeout: 60_000 });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  const saved = () => page.waitForResponse((r) => r.url().endsWith('/api/ai/settings') && r.request().method() === 'PUT');
  let answer = saved();
  await toggle.click();
  expect((await answer).ok()).toBe(true);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  const limit = page.getByLabel(s.limit);
  const block = page.locator('[data-auto-translate]');
  await limit.fill('0');
  await limit.press('Enter');
  await expect(block.getByRole('alert')).toHaveText(s.limitError);
  await limit.fill('250');
  answer = saved();
  await block.getByRole('button', { name: s.save }).click();
  expect((await answer).ok()).toBe(true);
  await page.reload();
  await expect(limit).toHaveValue('250', { timeout: 60_000 });

  answer = saved();
  await page.getByRole('switch', { name: en.AiStudio.features.items.translate.name, exact: true }).click();
  expect((await answer).ok()).toBe(true);
  await expect(toggle).toBeDisabled();
  await expect(block).toContainText(s.needsTranslation);
});
