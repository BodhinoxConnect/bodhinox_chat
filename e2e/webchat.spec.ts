// v1.2-w4 website chat widget, end to end: the real loader on a made-up customer site (served with
// page.route, so nothing leaves the machine) talks to the real app. Embed, chat, an agent reply, a
// disallowed site, mobile, keyboard, axe, the JS API and the install check.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test, type Frame, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { eventually, withDb } from './journeys';

// Chromium may block a public-looking page from reaching localhost (private network rules); only here.
test.use({ launchOptions: { args: ['--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks'] } });

const APP = `http://localhost:${process.env.E2E_PORT || '3100'}`;
const EVIL = 'evil.e2e-widget.test';

function hostPage(key: string, extra = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shop</title></head>
<body><main><h1>Shop</h1><p>Welcome.</p>${extra}</main>
<script async src="${APP}/widget/v1.js" data-bodhinox-widget="${key}"></script></body></html>`;
}

async function serve(page: Page, host: string, extra = '') {
  const { webchat } = fixtures();
  // The loader uses a closed shadow root, which Playwright cannot pierce; open it on the test host page only.
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function attachOpen(init: ShadowRootInit) { return attach.call(this, { ...init, mode: 'open' }); };
  });
  await page.route(`http://${host}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: hostPage(webchat.key, extra) }));
}

const launcher = (page: Page) => page.locator('[data-bodhinox-chat]').locator('button');
const frameEl = (page: Page) => page.locator('[data-bodhinox-chat]').locator('iframe');

async function chatFrame(page: Page): Promise<Frame> {
  const handle = await frameEl(page).elementHandle();
  const frame = await handle!.contentFrame();
  await frame!.waitForSelector('[data-testid="webchat-frame"]');
  return frame!;
}

async function openChat(page: Page): Promise<Frame> {
  await launcher(page).click();
  await expect(frameEl(page)).toBeVisible();
  const frame = await chatFrame(page);
  // Focus moves to the composer once the frame has hydrated and the loader said it is open.
  await expect(frame.locator('#webchat-composer')).toBeFocused({ timeout: 30_000 });
  return frame;
}

async function conversationId(accountId: string): Promise<string> {
  return eventually(() => withDb(async (db) => (await db.query<{ id: string }>(
    "SELECT id::text AS id FROM conversations WHERE account_id=$1 AND channel='webchat' ORDER BY created_at DESC LIMIT 1", [accountId])).rows[0]?.id));
}

test.describe('website chat widget (v1.2-w4)', () => {
  // next dev compiles a route on its first request and then reloads open pages, which would drop a chat
  // message mid-send: compile every route the widget uses first (the refused answers are fine).
  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    const { key } = fixtures().webchat;
    const api = `${APP}/api/public/webchat/${key}`;
    const timeout = 60_000;
    await request.get(`${APP}/widget/v1.js`, { timeout });
    await request.get(`${APP}/widget/frame/${key}`, { timeout });
    await request.get(`${api}/config`, { timeout });
    await request.get(`${api}/messages`, { timeout });
    for (const route of ['session', 'messages', 'read']) await request.post(`${api}/${route}`, { data: {}, timeout });
  });

  test('embeds, chats, gets the agent reply, shows unread and marks it read', async ({ page }) => {
    const { webchat, accountA } = fixtures();
    await serve(page, webchat.host);
    const frameResponse = page.waitForResponse((r) => r.url().startsWith(`${APP}/widget/frame/`));
    await page.goto(`http://${webchat.host}/products?utm_source=e2e`);
    await expect(launcher(page)).toBeVisible();
    const frame = await openChat(page);
    const response = await frameResponse;
    expect(response.headers()['content-security-policy']).toContain(`http://${webchat.host}`);
    expect(response.headers()['content-security-policy']).toContain('frame-ancestors');
    expect(response.headers()['x-frame-options']).toBeUndefined();

    const text = `Hello from e2e ${Date.now()}`;
    await frame.locator('#webchat-composer').fill(text);
    await frame.locator('#webchat-composer').press('Enter');
    await expect(frame.locator('[data-testid="webchat-message"][data-from="visitor"]', { hasText: text })).toBeVisible();
    await expect(frame.locator('[data-testid="webchat-message-state"]')).toHaveCount(0, { timeout: 15_000 });
    const conversation = await conversationId(accountA);
    const stored = await withDb(async (db) => (await db.query('SELECT 1 FROM messages WHERE conversation_id=$1 AND content_text=$2', [conversation, text])).rowCount);
    expect(stored).toBe(1);

    const reply = `Agent reply ${Date.now()}`;
    await withDb((db) => db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status)
      VALUES($1,$2,'agent','text',$3,'sent')`, [accountA, conversation, reply]));
    await expect(frame.locator('[data-testid="webchat-message"][data-from="team"]', { hasText: reply })).toBeVisible({ timeout: 15_000 });

    await frame.locator('[data-testid="webchat-close"]').click();
    await expect(frameEl(page)).toBeHidden();
    const later = `Second reply ${Date.now()}`;
    await withDb((db) => db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status)
      VALUES($1,$2,'agent','text',$3,'sent')`, [accountA, conversation, later]));
    // Closed polling runs every 20 s; the badge shows once the reply arrives.
    await expect(launcher(page)).toHaveAttribute('aria-label', /1/, { timeout: 40_000 });
    await launcher(page).click();
    await expect(frame.locator('[data-testid="webchat-message"]', { hasText: later })).toBeVisible();
    await eventually(() => withDb(async (db) => (await db.query(
      "SELECT 1 FROM messages WHERE conversation_id=$1 AND content_text=$2 AND status='read'", [conversation, later])).rowCount === 1));
  });

  test('a site that is not allowed gets no launcher and cannot frame the chat', async ({ page }) => {
    const { webchat } = fixtures();
    await serve(page, EVIL, `<iframe id="forced" title="forced" src="${APP}/widget/frame/${webchat.key}"></iframe>`);
    const blocked = page.waitForResponse((r) => r.url().startsWith(`${APP}/widget/frame/`));
    await page.goto(`http://${EVIL}/`);
    const response = await blocked;
    expect(response.headers()['content-security-policy']).not.toContain(EVIL);
    await page.waitForTimeout(1500);
    await expect(launcher(page)).toHaveCount(0);
    const forced = await page.locator('#forced').elementHandle();
    const inner = await forced!.contentFrame();
    expect(await inner!.locator('[data-testid="webchat-frame"]').count()).toBe(0);
  });

  test('covers the screen on a phone and closes back to the launcher', async ({ browser }) => {
    const { webchat } = fixtures();
    const context = await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    await serve(page, webchat.host);
    await page.goto(`http://${webchat.host}/`);
    const frame = await openChat(page);
    const box = await frameEl(page).boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(389);
    expect(box?.height).toBeGreaterThanOrEqual(790);
    await frame.locator('[data-testid="webchat-close"]').click();
    await expect(launcher(page)).toBeVisible();
    await context.close();
  });

  test('works from the keyboard and passes axe', async ({ page }) => {
    const { webchat } = fixtures();
    await serve(page, webchat.host);
    await page.goto(`http://${webchat.host}/`);
    await expect(launcher(page)).toBeVisible();
    await launcher(page).focus();
    await page.keyboard.press('Enter');
    await expect(frameEl(page)).toBeVisible();
    const frame = await chatFrame(page);
    await expect(frame.locator('#webchat-composer')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(frameEl(page)).toBeHidden();
    await expect(launcher(page)).toBeFocused();

    await page.keyboard.press('Enter');
    const open = await chatFrame(page);
    await open.addScriptTag({ path: path.join(process.cwd(), 'node_modules/axe-core/axe.min.js') });
    const violations = await open.evaluate(async () => {
      const axe = (window as unknown as { axe: { run(): Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe;
      return (await axe.run()).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id);
    });
    expect(violations).toEqual([]);
  });

  test('BodhinoxChat.open, close and toggle drive the widget', async ({ page }) => {
    const { webchat } = fixtures();
    await serve(page, webchat.host);
    await page.goto(`http://${webchat.host}/`);
    await expect(launcher(page)).toBeVisible();
    await page.evaluate(() => (window as unknown as { BodhinoxChat: { open(): void } }).BodhinoxChat.open());
    await expect(frameEl(page)).toBeVisible();
    await page.evaluate(() => (window as unknown as { BodhinoxChat: { close(): void } }).BodhinoxChat.close());
    await expect(frameEl(page)).toBeHidden();
    await page.evaluate(() => (window as unknown as { BodhinoxChat: { toggle(): void } }).BodhinoxChat.toggle());
    await expect(frameEl(page)).toBeVisible();
  });

  test('#bodhinox-chat=open opens the chat and records the visit', async ({ page }) => {
    const { webchat } = fixtures();
    await serve(page, webchat.host);
    await page.goto(`http://${webchat.host}/#bodhinox-chat=open`);
    await expect(frameEl(page)).toBeVisible();
    await chatFrame(page);
    // The frame opens a visit once the loader sends init.
    await eventually(() => withDb(async (db) => (await db.query('SELECT 1 FROM web_chat_sessions WHERE web_widget_id=$1', [webchat.widgetId])).rowCount));
  });

  test('Check now in Settings shows the site that opened the chat', async ({ page }) => {
    const { webchat, accountA, users } = fixtures();
    // One visit, stored as POST session does (no browser part, so a slow first compile costs one page only).
    await withDb((db) => db.query(`WITH visitor AS (
        INSERT INTO web_visitors(account_id,web_widget_id,token_hash) VALUES($1,$2,$3) RETURNING id)
      INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id,page_url) SELECT $1,$2,id,$4 FROM visitor`,
    [accountA, webchat.widgetId, createHash('sha256').update(randomUUID()).digest('hex'), `http://${webchat.host}/`]));
    await login(page, users.admin);
    await page.goto('/settings?tab=webchat');
    await page.locator('[data-testid="webchat-widget-row"]').first().click();
    await page.locator('[data-testid="webchat-install-check"]').click();
    await expect(page.locator('[data-testid="webchat-install-seen"]')).toContainText(webchat.host);
    await expect(page.locator('[data-testid="webchat-preview"]')).toHaveAttribute('src', `/widget/frame/${webchat.key}?preview=1`);
  });
});
