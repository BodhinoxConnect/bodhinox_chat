import { expect, test, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';

// v1.1-p Arabic and right-to-left (APP_EXTRA_LOCALES=ar comes from scripts/e2e-server.cjs). As in hindi.spec.ts the
// language comes from the cookie and the locale answer is stubbed, so nothing is stored for the shared test user.

const KEY_PATH = /^[A-Z][A-Za-z]+\.[a-zA-Z]/;
let conversationId = '';

test.beforeAll(async () => {
  const { accountA, users, runId } = fixtures();
  const db = await testDatabase();
  try {
    const contact = await db.query<{ id: string }>(
      'INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
      [accountA, users.owner.id, `Arabic ${runId}`, `97150${String(Date.now()).slice(-7)}`]);
    conversationId = (await db.query<{ id: string }>(
      `INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at)
       VALUES($1,$2,$3,'open','hello',NOW()) RETURNING id`, [accountA, users.owner.id, contact.rows[0].id])).rows[0].id;
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','Hello, can you help?')",
      [accountA, conversationId]);
  } finally {
    await db.end();
  }
});

async function inArabic(page: Page) {
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);
}

async function mirrored(page: Page) {
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', 'ar');
  await expect(html).toHaveAttribute('dir', 'rtl');
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(/Arabic/i);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling').toBe(true);
  for (const heading of await page.getByRole('heading').allInnerTexts()) expect(heading).not.toMatch(KEY_PATH);
}

/** The seeded customer message: how its direction is resolved, and its gap to each edge of the paragraph. */
async function messageText(page: Page) {
  const text = page.locator('p.text-sm.whitespace-pre-wrap').filter({ hasText: /^Hello, can you help\?$/ });
  await expect(text).toBeVisible();
  return text.evaluate((p) => {
    // Wide enough that the side the text starts from shows; the order of its letters is the same either way.
    p.style.width = '400px';
    const range = document.createRange();
    range.selectNodeContents(p);
    const ink = range.getBoundingClientRect();
    const box = p.getBoundingClientRect();
    return { bidi: getComputedStyle(p).unicodeBidi, left: ink.left - box.left, right: box.right - ink.right };
  });
}

const SIDEBAR = '[data-support-area="shell.sidebar"]';
/** Where the middle of an element is, as a share of the screen width from the left. */
async function middle(page: Page, selector: string) {
  const box = (await page.locator(selector).first().boundingBox())!;
  return (box.x + box.width / 2) / page.viewportSize()!.width;
}

test('the daily screens mirror on a desktop', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, fixtures().users.owner);
  await settled(page);
  await inArabic(page);

  for (const path of [`/inbox?c=${conversationId}`, '/contacts', '/settings']) {
    await page.goto(path);
    await settled(page);
    await mirrored(page);
    expect(await middle(page, SIDEBAR), path).toBeGreaterThan(0.5);
    await expect(page.locator(SIDEBAR).getByText('جهات الاتصال', { exact: true }).first()).toBeVisible();
  }

  await page.goto(`/inbox?c=${conversationId}`);
  await settled(page);
  const text = await messageText(page);
  expect(text.bidi).toBe('plaintext');
  expect(text.left, 'an English message starts at the left').toBeLessThan(2);
  expect(text.right).toBeGreaterThan(20);
  const panel = page.locator('[data-contact-panel]');
  if (!(await panel.isVisible())) await page.locator('[data-thread-who]').click();
  await expect(panel).toBeVisible();
  expect(await middle(page, '[data-contact-panel]')).toBeLessThan(0.5);
});

test('the daily screens mirror on a phone, and the menu opens from the right', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixtures().users.owner);
  await settled(page);
  await inArabic(page);

  for (const path of ['/inbox', '/contacts', '/settings']) {
    await page.goto(path);
    await settled(page);
    await mirrored(page);
  }
  // The dev server's own "N" badge sits over the menu button here; a real build has none.
  await page.addStyleTag({ content: 'nextjs-portal { display: none }' });
  await page.getByRole('button', { name: 'فتح القائمة', exact: true }).click();
  // The drawer slides in from the right and floats 8px off the edge.
  await expect.poll(async () => {
    const box = (await page.locator(SIDEBAR).boundingBox())!;
    return Math.round(box.x + box.width);
  }).toBe(382);
});

test('without Arabic the page reads left to right', async ({ page }) => {
  await login(page, fixtures().users.owner);
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  expect(await middle(page, SIDEBAR)).toBeLessThan(0.5);
  await page.goto(`/inbox?c=${conversationId}`);
  await settled(page);
  expect((await messageText(page)).bidi, 'the Arabic rule does not apply').not.toBe('plaintext');
});

test('a message the customer edited says so, also in Arabic on a phone (A04 249)', async ({ page }) => {
  test.setTimeout(240_000);
  const db = await testDatabase();
  try {
    await db.query('UPDATE messages SET edited_by_customer_at=NOW() WHERE conversation_id=$1', [conversationId]);
  } finally {
    await db.end();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixtures().users.owner);
  await settled(page);
  await inArabic(page);
  await page.goto(`/whatsapp/inbox?c=${conversationId}`);
  const mark = page.locator('[data-message-edited]');
  await expect(mark).toHaveText('معدّلة', { timeout: 90_000 });
  await expect(mark).toBeInViewport({ ratio: 1 });
  await mirrored(page);
  await page.unrouteAll();
  await page.context().clearCookies({ name: 'bodhinox_locale' });
  await page.reload();
  await expect(mark).toHaveText('Edited', { timeout: 90_000 });
  await expect(mark).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(mark).toBeInViewport({ ratio: 1 });
});
