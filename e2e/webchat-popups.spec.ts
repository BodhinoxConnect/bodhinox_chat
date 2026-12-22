// v2.2-f website pop-ups, end to end: the real loader and pop-up script on a made-up customer site (page.route, so nothing leaves
// the machine) talk to the real app. WhatsApp itself is intercepted.
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { fixtures } from './fixtures';
import { withDb } from './journeys';

// Chromium may block a public-looking page from reaching localhost (private network rules); only here.
test.use({ launchOptions: { args: ['--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks'] } });

const APP = `http://localhost:${process.env.E2E_PORT || '3100'}`;
const EVIL = 'evil.e2e-popups.test';
type Site = { key: string; popupId: string };

/** A widget of its own with one pop-up. */
async function site(kind: 'welcome' | 'timed' | 'exit_intent' | 'coupon', body = 'Today only'): Promise<Site> {
  const { webchat, accountB } = fixtures();
  const key = `wk_${randomBytes(18).toString('base64url')}`;
  const popupId = await withDb(async (db) => {
    const widget = (await db.query<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id',
      [accountB, `E2E pop-up ${randomUUID().slice(0, 8)}`, key, [webchat.host]])).rows[0].id;
    const number = (await db.query<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default,display_phone_number)
      SELECT a.id,a.owner_user_id,$2,'e2e-only','connected',false,'919800000000' FROM accounts a WHERE a.id=$1 RETURNING id`, [accountB, `e2e-${randomUUID()}`])).rows[0].id;
    return (await db.query<{ id: string }>(`INSERT INTO web_popups(account_id,web_widget_id,name,kind,enabled,whatsapp_config_id,content,rules,message_text,reply_text)
      VALUES($1,$2,'E2E',$3,true,$4,$5,$6,'Hi, my coupon please','SAVE10') RETURNING id`, [accountB, widget, kind, number,
      { headline: 'Get 10% off', body, button_label: '', badge: '10% OFF', fine_print: 'Once per person', collect_phone: true },
      { pages: { mode: 'all', patterns: [] }, devices: 'all', after_seconds: 1, scroll_percent: null, repeat_days: 7 }])).rows[0].id;
  });
  return { key, popupId };
}
const remove = ({ key, popupId }: Site) => withDb(async (db) => {
  const { rows } = await db.query<{ whatsapp_config_id: string }>('SELECT whatsapp_config_id FROM web_popups WHERE id=$1', [popupId]);
  await db.query('DELETE FROM web_widgets WHERE public_key=$1', [key]);
  await db.query('DELETE FROM whatsapp_config WHERE id=$1', [rows[0]?.whatsapp_config_id]);
});

async function serve(page: Page, host: string, key: string, headers: Record<string, string> = {}) {
  // The script uses a closed shadow root, which Playwright cannot pierce; open it on the test host page only.
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function attachOpen(init: ShadowRootInit) { return attach.call(this, { ...init, mode: 'open' }); };
  });
  await page.route(`http://${host}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', headers,
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shop</title></head>
<body><main><h1>Shop</h1><p>Welcome.</p></main><script async src="${APP}/widget/v1.js" data-bodhinox-widget="${key}"></script></body></html>` }));
}
const card = (page: Page) => page.locator('[data-bodhinox-popup-host]').getByRole('dialog');

test.describe('website pop-ups (v2.2-f)', () => {
  // next dev compiles a route on its first request: do that before the timed parts (the refused answers are fine).
  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    const api = `${APP}/api/public/webchat/${fixtures().webchat.key}`;
    const timeout = 60_000;
    await request.get(`${APP}/widget/popups-v1.js`, { timeout });
    await request.get(`${api}/config`, { timeout });
    await request.get(`${api}/popups`, { timeout });
    await request.post(`${api}/popups/${randomUUID()}/code`, { data: {}, timeout });
  });

  test('a coupon appears, is accessible, and opens WhatsApp with a code', async ({ page, context }) => {
    const { webchat } = fixtures();
    const own = await site('coupon');
    try {
      await serve(page, webchat.host, own.key);
      await context.route('https://wa.me/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>WhatsApp</title>' }));
      await page.goto(`http://${webchat.host}/shop`);
      await expect(card(page)).toBeVisible({ timeout: 30_000 });
      await expect(card(page)).toContainText('10% OFF');
      await page.addScriptTag({ path: path.join(process.cwd(), 'node_modules/axe-core/axe.min.js') });
      const problems = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run(target: string): Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe;
        return (await axe.run('[data-bodhinox-popup-host]')).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id);
      });
      expect(problems).toEqual([]);

      const opened = context.waitForEvent('page');
      await card(page).getByRole('button', { name: 'Get it on WhatsApp' }).click();
      const tab = await opened;
      await tab.waitForURL(/^https:\/\/wa\.me\/919800000000/);
      const code = /CODE ([A-Z2-9]{8})$/.exec(new URL(tab.url()).searchParams.get('text') ?? '')?.[1];
      expect(code).toBeTruthy();
      expect(await withDb(async (db) => (await db.query('SELECT page_path, contact_id FROM web_popup_codes WHERE popup_id=$1 AND code=$2', [own.popupId, code])).rows))
        .toEqual([{ page_path: '/shop', contact_id: null }]);
      await expect(card(page)).toHaveCount(0);
    } finally { await remove(own); }
  });

  test('a site with a strict policy and no inline styles still gets it', async ({ page }) => {
    const { webchat } = fixtures();
    const own = await site('timed');
    try {
      await serve(page, webchat.host, own.key, { 'content-security-policy': `default-src 'none'; script-src ${APP}; connect-src ${APP}; style-src 'none'` });
      await page.goto(`http://${webchat.host}/`);
      await expect(card(page)).toBeVisible({ timeout: 30_000 });
      expect(await card(page).evaluate((node) => getComputedStyle(node).position)).toBe('fixed');
    } finally { await remove(own); }
  });

  test('a long welcome card on a phone held sideways keeps its close button on the screen', async ({ page }) => {
    const { webchat } = fixtures();
    const own = await site('welcome', 'A long text about the offer. '.repeat(10));
    try {
      await page.setViewportSize({ width: 667, height: 320 });
      await serve(page, webchat.host, own.key);
      await page.goto(`http://${webchat.host}/`);
      const close = card(page).getByRole('button').last();
      await expect(close).toBeInViewport({ ratio: 1, timeout: 30_000 });
      await close.click();
      await expect(card(page)).toHaveCount(0);
    } finally { await remove(own); }
  });

  test('leaving the page shows it once per visit', async ({ page }) => {
    const { webchat } = fixtures();
    const own = await site('exit_intent');
    const leave = () => page.evaluate(() => document.dispatchEvent(new MouseEvent('mouseout', { clientY: -1, relatedTarget: null, bubbles: true })));
    try {
      await serve(page, webchat.host, own.key);
      await page.goto(`http://${webchat.host}/`);
      await expect(async () => { await leave(); await expect(card(page)).toBeVisible({ timeout: 500 }); }).toPass({ timeout: 30_000 });
      await leave();
      await expect(page.locator('[data-bodhinox-popup-host]')).toHaveCount(1);
      const listed = page.waitForResponse((response) => response.url().endsWith('/popups'));
      await page.reload();
      await listed;
      await page.waitForTimeout(3000);
      await leave();
      await expect(card(page)).toHaveCount(0);
    } finally { await remove(own); }
  });

  test('a site that is not allowed shows nothing', async ({ page }) => {
    const own = await site('timed');
    try {
      await serve(page, EVIL, own.key);
      await page.goto(`http://${EVIL}/`);
      await page.waitForTimeout(4000);
      await expect(page.locator('[data-bodhinox-popup-host]')).toHaveCount(0);
      expect(await withDb(async (db) => (await db.query('SELECT 1 FROM web_popup_codes WHERE popup_id=$1', [own.popupId])).rowCount)).toBe(0);
    } finally { await remove(own); }
  });
});
