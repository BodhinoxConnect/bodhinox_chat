// v1.2-w4 website chat widget, end to end: the real loader on a made-up customer site (served with
// page.route, so nothing leaves the machine) talks to the real app. Embed, chat, an agent reply, a
// disallowed site, mobile, keyboard, axe, the JS API and the install check.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test, type Frame, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { eventually, withDb } from './journeys';

// Chromium may block a public-looking page from reaching localhost (private network rules); only here.
test.use({ launchOptions: { args: ['--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks'] } });

const APP = `http://localhost:${process.env.E2E_PORT || '3100'}`;
const EVIL = 'evil.e2e-widget.test';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** A widget of its own for one test, so the shared one keeps its settings. */
async function ownWidget(settings: object, prechat: object, appearance: object = {}): Promise<string> {
  const { webchat, accountB } = fixtures();
  const key = `wk_${randomBytes(18).toString('base64url')}`;
  await withDb((db) => db.query(`INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings,prechat_form,appearance) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [accountB, `E2E ${randomUUID().slice(0, 8)}`, key, [webchat.host], settings, prechat, appearance]));
  return key;
}
const removeWidget = (key: string) => withDb((db) => db.query('UPDATE web_widgets SET deleted_at=now(), enabled=false WHERE public_key=$1', [key]));

async function axeProblems(frame: Frame): Promise<string[]> {
  await frame.addScriptTag({ path: path.join(process.cwd(), 'node_modules/axe-core/axe.min.js') });
  return frame.evaluate(async () => {
    const axe = (window as unknown as { axe: { run(): Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe;
    return (await axe.run()).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id);
  });
}

function hostPage(key: string, extra = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shop</title></head>
<body><main><h1>Shop</h1><p>Welcome.</p>${extra}</main>
<script async src="${APP}/widget/v1.js" data-bodhinox-widget="${key}"></script></body></html>`;
}

async function serve(page: Page, host: string, extra = '', key = fixtures().webchat.key, headers: Record<string, string> = {}) {
  // The loader uses a closed shadow root, which Playwright cannot pierce; open it on the test host page only.
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function attachOpen(init: ShadowRootInit) { return attach.call(this, { ...init, mode: 'open' }); };
  });
  await page.route(`http://${host}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', headers, body: hostPage(key, extra) }));
}

const launcher = (page: Page) => page.locator('[data-bodhinox-chat-host]').locator('button');
const frameEl = (page: Page) => page.locator('[data-bodhinox-chat-host]').locator('iframe');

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
    for (const route of ['session', 'messages', 'read', 'details']) await request.post(`${api}/${route}`, { data: {}, timeout });
  });

  test('embeds, chats, gets the agent reply, shows unread and marks it read', async ({ page }) => {
    const { webchat, accountB } = fixtures();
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
    const conversation = await conversationId(accountB);
    const stored = await withDb(async (db) => (await db.query('SELECT 1 FROM messages WHERE conversation_id=$1 AND content_text=$2', [conversation, text])).rowCount);
    expect(stored).toBe(1);

    const reply = `Agent reply ${Date.now()}`;
    await withDb((db) => db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status)
      VALUES($1,$2,'agent','text',$3,'sent')`, [accountB, conversation, reply]));
    await expect(frame.locator('[data-testid="webchat-message"][data-from="team"]', { hasText: reply })).toBeVisible({ timeout: 15_000 });

    await frame.locator('[data-testid="webchat-close"]').click();
    await expect(frameEl(page)).toBeHidden();
    const later = `Second reply ${Date.now()}`;
    await withDb((db) => db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status)
      VALUES($1,$2,'agent','text',$3,'sent')`, [accountB, conversation, later]));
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
    expect(await axeProblems(open)).toEqual([]);
  });

  test('[v1.2-w5] asks for the details and consent before the chat, then sends a starter question', async ({ page }) => {
    const { webchat } = fixtures();
    const key = await ownWidget({}, {
      mode: 'before', fields: { name: 'required', email: 'optional', phone: 'off' }, questions: [],
      consent: { enabled: true, text: 'I agree to be contacted.', policy_url: 'https://example.com/privacy', version: 'v0123456789ab' }, consent_history: [],
      whatsapp_opt_in: { enabled: false, text: '' }, starters: ['Where is my order?'],
    });
    try {
      await serve(page, webchat.host, `<script>addEventListener('load', function () { var n = setInterval(function () {
        if (window.BodhinoxChat) { clearInterval(n); window.BodhinoxChat.identify({ email: 'asha@example.com' }); } }, 50); })</script>`, key);
      await page.goto(`http://${webchat.host}/`);
      await launcher(page).click();
      const frame = await chatFrame(page);
      await expect(frame.locator('#webchat-details-name')).toBeFocused({ timeout: 30_000 });
      await expect(frame.locator('#webchat-details-email')).toHaveValue('asha@example.com');
      await expect(frame.locator('#webchat-composer')).toHaveCount(0);
      expect(await axeProblems(frame)).toEqual([]);

      // Nothing is sent without the name and the consent box; the first problem takes the focus.
      let posted = 0;
      page.on('request', (r) => { if (r.url().endsWith(`/${key}/details`)) posted += 1; });
      await frame.locator('[data-testid="webchat-details-submit"]').click();
      await expect(frame.locator('#webchat-details-name-error')).toBeVisible();
      await expect(frame.locator('#webchat-details-consent-error')).toBeVisible();
      await expect(frame.locator('#webchat-details-name')).toBeFocused();
      expect(posted).toBe(0);

      await frame.locator('#webchat-details-name').fill('Asha');
      await frame.locator('#webchat-details-consent').check();
      await frame.locator('[data-testid="webchat-details-submit"]').click();
      await expect(frame.locator('#webchat-composer')).toBeFocused({ timeout: 30_000 });
      await frame.locator('[data-testid="webchat-starters"] button').click();
      await expect(frame.locator('[data-testid="webchat-message"][data-from="visitor"]', { hasText: 'Where is my order?' })).toBeVisible();
      await expect(frame.locator('[data-testid="webchat-starters"]')).toHaveCount(0);
      const row = await eventually(() => withDb(async (db) => (await db.query<{ name: string; email: string; consent_version: string }>(
        `SELECT c.name, c.email, s.consent_version FROM web_chat_sessions s JOIN web_widgets w ON w.id=s.web_widget_id JOIN contacts c ON c.id=s.contact_id
          WHERE w.public_key=$1 AND s.conversation_id IS NOT NULL`, [key])).rows[0]));
      expect(row).toEqual({ name: 'Asha', email: 'asha@example.com', consent_version: 'v0123456789ab' });
    } finally {
      await removeWidget(key);
    }
  });

  test('[v1.2-w5] attaches a photo, shows it, and renews an expired file link', async ({ page }) => {
    const { webchat } = fixtures();
    const key = await ownWidget({ visitor_uploads: true }, {});
    try {
      // File storage is not part of this environment: the upload, the listing and the file are answered here.
      const id = randomUUID();
      const at = new Date().toISOString();
      let listings = 0;
      let uploaded: { name: string | null; type: string | null } | null = null;
      const media = (e: number) => `${APP}/api/public/webchat/${key}/media/${id}?e=${e}&s=x`;
      const soon = () => Math.floor(Date.now() / 1000);
      await page.route(`${APP}/api/public/webchat/${key}/uploads**`, async (route) => {
        uploaded = { name: await route.request().headerValue('x-file-name'), type: await route.request().headerValue('content-type') };
        await route.fulfill({ status: 201, json: { id, at } });
      });
      await page.route(`${APP}/api/public/webchat/${key}/messages**`, (route) => {
        if (!uploaded) return route.fulfill({ json: { messages: [] } });
        listings += 1;
        return route.fulfill({ json: { messages: [{ id, from: 'visitor', text: 'image.png', at,
          file: { url: media(soon() + 900), name: 'image.png', mime: 'image/png' } }] } });
      });
      await page.route(`${APP}/api/public/webchat/${key}/media/**`, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
      await serve(page, webchat.host, '', key);
      await page.goto(`http://${webchat.host}/`);
      const frame = await openChat(page);
      const input = frame.locator('[data-testid="webchat-file-input"]');
      await input.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
      await expect(frame.locator('[data-testid="webchat-notice"]')).toBeVisible();
      expect(uploaded).toBeNull();
      await input.setInputFiles({ name: 'my photo.png', mimeType: 'image/png', buffer: PNG });
      await expect(frame.locator('[data-testid="webchat-file"] img')).toBeVisible({ timeout: 15_000 });
      await expect(frame.locator('[data-testid="webchat-message"]')).toHaveCount(1);
      expect(uploaded).toEqual({ name: 'my%20photo.png', type: 'application/octet-stream' });
      expect(listings).toBeGreaterThan(0);
      expect(await axeProblems(frame)).toEqual([]);
    } finally {
      await removeWidget(key);
    }
  });

  test('[v1.2-w6] a colour and header text saved in Settings reach the customer site', async ({ page }) => {
    const { webchat, outsider } = fixtures();
    const key = await ownWidget({}, {});
    const { name } = await withDb(async (db) => (await db.query<{ name: string }>('SELECT name FROM web_widgets WHERE public_key=$1', [key])).rows[0]);
    try {
      await login(page, outsider);
      await page.goto('/settings?tab=webchat');
      await page.locator('[data-testid="webchat-widget-row"]', { hasText: name }).click();
      await page.locator('#webchat-widget-tab-appearance').click();
      await page.locator('#webchat-appearance-color').fill('#8a1c4a');
      await page.locator('#webchat-appearance-title').fill('Asha {Shop}');
      await expect(page.locator('[data-testid="webchat-appearance-preview"] h1')).toHaveText('Asha {Shop}');
      await expect(page.locator('[data-testid="webchat-appearance-branding"]')).toHaveAttribute('aria-checked', 'false');
      const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/webchat/widgets/'));
      await page.locator('[data-testid="webchat-appearance-save"]').click();
      expect((await saved).status()).toBe(200);

      await serve(page, webchat.host, '', key);
      // The preview on the General tab just filled the 15 s gate cache, so the saved look may take that long.
      await expect(async () => {
        await page.goto(`http://${webchat.host}/`);
        await expect(launcher(page)).toHaveCSS('background-color', 'rgb(138, 28, 74)');
        await expect((await openChat(page)).locator('h1')).toHaveText('Asha {Shop}', { timeout: 1_000 });
      }).toPass({ timeout: 45_000 });
      const frame = await chatFrame(page);
      await expect(frame.locator('[data-testid="webchat-powered-by"]')).toBeVisible();
      expect(await axeProblems(frame)).toEqual([]);
    } finally {
      await removeWidget(key);
    }
  });

  test('[v1.2-w6] the chat follows the visitor\'s dark mode only when the owner turned it on', async ({ page }) => {
    const { webchat } = fixtures();
    await page.emulateMedia({ colorScheme: 'dark' });
    for (const mode of ['auto', 'light'] as const) {
      const key = await ownWidget({}, {}, { dark_mode: mode, language: 'ko' });
      try {
        await page.unrouteAll();
        await serve(page, webchat.host, '', key);
        await page.goto(`http://${webchat.host}/`);
        const frame = await openChat(page);
        await expect(frame.locator('html')).toHaveAttribute('data-mode', mode === 'auto' ? 'dark' : 'light');
        await expect(frame.locator('html')).toHaveAttribute('lang', 'ko');
      } finally {
        await removeWidget(key);
      }
    }
  });

  test('[v1.2-w6] a site whose img-src blocks the launcher picture gets the icon', async ({ page }) => {
    const { webchat } = fixtures();
    const key = await ownWidget({}, {}, { launcher_image: randomUUID() });
    try {
      await page.addInitScript(() => {
        const blocked: string[] = [];
        Object.assign(window, { blocked });
        document.addEventListener('securitypolicyviolation', (event) => blocked.push(event.effectiveDirective));
      });
      await serve(page, webchat.host, '', key, { 'content-security-policy': "img-src 'self'" });
      await page.goto(`http://${webchat.host}/`);
      await expect(launcher(page).locator('svg')).toBeVisible();
      await expect(launcher(page).locator('img')).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { blocked: string[] }).blocked)).toContain('img-src');
    } finally {
      await removeWidget(key);
    }
  });

  test('[v1.2-w7] rules saved in Settings: own button, hidden launcher, excluded pages and the teaser', async ({ page }) => {
    const { webchat, outsider } = fixtures();
    const key = await ownWidget({}, {});
    const { name } = await withDb(async (db) => (await db.query<{ name: string }>('SELECT name FROM web_widgets WHERE public_key=$1', [key])).rows[0]);
    const host = page.locator('[data-bodhinox-chat-host]');
    const own = page.locator('#own');
    try {
      await login(page, outsider);
      await page.goto('/settings?tab=webchat');
      await page.locator('[data-testid="webchat-widget-row"]', { hasText: name }).click();
      await page.locator('#webchat-widget-tab-rules').click();
      await page.locator('#webchat-rules-mode').click();
      await page.getByRole('option', { name: 'All pages except these' }).click();
      await page.locator('#webchat-rules-patterns').fill('/hidden*');
      await page.locator('#webchat-rules-test').fill(`http://${webchat.host}/hidden/page`);
      await expect(page.locator('[data-testid="webchat-rules-test-result"]')).toHaveText('The widget is hidden on this page.');
      await page.locator('[data-testid="webchat-rules-launcher"]').click();
      const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/webchat/widgets/'));
      await page.locator('[data-testid="webchat-rules-save"]').click();
      expect((await saved).status()).toBe(200);

      // Duplicate opens the copy, which is switched off.
      await page.locator('#webchat-widget-tab-general').click();
      await page.locator('[data-testid="webchat-duplicate"]').click();
      await expect(page.getByRole('heading', { name: `${name} (2)` })).toBeVisible();
      await withDb((db) => db.query('UPDATE web_widgets SET deleted_at=now() WHERE name=$1', [`${name} (2)`]));

      await serve(page, webchat.host, '<button id="own" data-bodhinox-chat="toggle">Chat with us</button>', key);
      // The preview on the General tab just filled the 15 s gate cache, so the saved rules may take that long.
      await expect(async () => {
        await page.goto(`http://${webchat.host}/hidden/page`);
        await expect(host).toHaveCount(1);
        await expect(host).toHaveCSS('display', 'none', { timeout: 1_000 });
      }).toPass({ timeout: 45_000 });
      await own.click();
      await expect(frameEl(page)).toHaveCount(0);
      // A single-page navigation to an allowed page: the widget exists again, still without its launcher.
      await page.evaluate(() => history.pushState({}, '', '/shop'));
      await expect(host).not.toHaveCSS('display', 'none');
      await expect(host.locator('button')).toBeHidden();
      await own.click();
      await expect(frameEl(page)).toBeVisible();
      await own.click();
      await expect(frameEl(page)).toBeHidden();

      // The left side, offsets and the teaser; a launcher click reaches the page as a click on the host and toggles once.
      await withDb((db) => db.query(`UPDATE web_widgets SET display_rules='{"position":{"side":"left","offset_x":40,"offset_y":60},"teaser":{"enabled":true,"after_seconds":0}}' WHERE public_key=$1`, [key]));
      // Opening the chat above already used up today's teaser.
      await page.evaluate(() => localStorage.clear());
      const teaser = host.getByRole('button', { name: 'Questions? Chat with us.' });
      await expect(async () => {
        // Wait for the widget's settings: a reload drops a request that a busy server has not answered yet, so none would ever arrive.
        await Promise.all([page.waitForResponse((r) => r.url().includes(`/webchat/${key}/config`)), page.goto(`http://${webchat.host}/`)]);
        await expect(teaser).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 45_000 });
      const round = host.locator('button.l');
      const box = (await round.boundingBox())!;
      expect([box.x, page.viewportSize()!.height - box.y - box.height]).toEqual([40, 60]);
      await round.click();
      await expect(frameEl(page)).toBeVisible();
      await expect(teaser).toHaveCount(0);
      await expect(round).toHaveAttribute('aria-expanded', 'true');
    } finally {
      await removeWidget(key);
    }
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
    const { webchat, accountB, outsider } = fixtures();
    // One visit, stored as POST session does (no browser part, so a slow first compile costs one page only).
    await withDb((db) => db.query(`WITH visitor AS (
        INSERT INTO web_visitors(account_id,web_widget_id,token_hash) VALUES($1,$2,$3) RETURNING id)
      INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id,page_url) SELECT $1,$2,id,$4 FROM visitor`,
    [accountB, webchat.widgetId, createHash('sha256').update(randomUUID()).digest('hex'), `http://${webchat.host}/`]));
    await login(page, outsider);
    await page.goto('/settings?tab=webchat');
    await page.locator('[data-testid="webchat-widget-row"]').first().click();
    await page.locator('[data-testid="webchat-install-check"]').click();
    await expect(page.locator('[data-testid="webchat-install-seen"]')).toContainText(webchat.host);
    await expect(page.locator('[data-testid="webchat-preview"]')).toHaveAttribute('src', `/widget/frame/${webchat.key}?preview=1`);
  });
});
