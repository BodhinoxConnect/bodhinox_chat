import { expect, test, type Page } from '@playwright/test';
import ar from '../messages/ar.json';
import en from '../messages/en.json';
import { fixtures, login, settled } from './fixtures';

// A06 (112): "Collaboration invites" on Instagram > Home. Instagram is off in this run, so the channel, its status, the home numbers
// and the invites are answered here: Meta is never asked. The route itself: collaboration-invites.integration.test.ts.
const t = en.Instagram.collabInvites;
type Invite = { media_id: string; owner: string | null; caption: string | null; picture_url: string | null };
type Answer = { status: number; json: object; after?: Promise<void> } | 'lost';

const picture = (n: number) => `https://scontent.cdninstagram.com/e2e/${n}.svg`;
const INVITES: Invite[] = [
  { media_id: '1', owner: 'rose.and.thorn', caption: 'Our monsoon bouquet, made together with Bloom Boutique.\nOrders open on Friday.', picture_url: picture(1) },
  { media_id: '2', owner: 'a_very_long_shop_name_30_chars', caption: null, picture_url: null },
  { media_id: '3', owner: 'studio.pune', caption: 'Behind the scenes', picture_url: picture(3) },
];
const account = (id: string, username: string, connectionKind = 'unified') => ({ id, username, name: null, igUserId: id, status: 'active', connectionKind });

/** For the pictures someone looks at: E2E_SHOTS names a folder. */
const shot = (page: Page, name: string) => (process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' }) : null);
const at = (text: string, owner: string) => text.replace('{owner}', `\u2066@${owner}\u2069`);

/** `invites` is what a read answers; `writes` the answers to a decision in turn; `sent` what the browser asked for. */
async function stub(page: Page, options: { invites?: Invite[]; writes?: Answer[]; accounts?: object[]; on?: boolean } = {}) {
  const meta = { invites: options.invites ?? [...INVITES], writes: options.writes ?? [], sent: [] as unknown[], reads: 0 };
  await page.route('**/api/account/channels', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.channels.instagram = { channel: 'instagram', available: true, unavailableReason: null, enabled: true, explicit: true, connection: 'live', state: 'live' };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/instagram/status', (route) => route.fulfill({
    json: { enabled: true, ...(options.on === false ? {} : { collabInvitesEnabled: true }), accounts: options.accounts ?? [account('a1', 'bloom.boutique')] },
  }));
  await page.route('**/api/instagram/home**', (route) => route.fulfill({ json: { summary: {
    lastDays: { topFlows: [], topPosts: [], topLeadFlow: null, automatedMessages: 0, leads: 0, timeSaved: { hours: 0, minutes: 0 } }, defaults: [], nextMoves: [],
  } } }));
  await page.route('https://scontent.cdninstagram.com/**', (route) => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#e879a6"/><circle cx="32" cy="32" r="16" fill="#fff"/></svg>' }));
  await page.route('**/api/instagram/accounts/*/collaboration-invites', async (route) => {
    if (route.request().method() === 'GET') {
      meta.reads += 1;
      return route.fulfill({ json: { invites: meta.invites, more: false } });
    }
    meta.sent.push(route.request().postDataJSON());
    const answer = meta.writes.shift()!;
    if (answer === 'lost') return route.abort('connectionreset');
    await answer.after;
    return route.fulfill({ status: answer.status, json: answer.json });
  });
  return meta;
}

const card = (page: Page) => page.locator('[data-support-area="instagram.home.collab-invites"]');
async function open(page: Page) {
  await page.goto('/instagram/home');
  await expect(card(page)).toBeVisible({ timeout: 60_000 });
  await settled(page);
}

test('an admin reads, accepts and declines with the keyboard only', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.admin);
  const meta = await stub(page, { writes: [
    { status: 200, json: { result: 'accepted' } },
    { status: 422, json: { error: 'refused', code: 'refused' } },
    'lost', 'lost',
  ] });
  await open(page);
  expect(meta.reads, 'nothing is read before the click').toBe(0);
  await card(page).getByRole('button', { name: t.show }).focus();
  await page.keyboard.press('Enter');
  const items = card(page).getByRole('listitem');
  await expect(items).toHaveCount(3);
  await expect(card(page).getByRole('status')).toHaveText(t.count.replace('{count}', '3'));
  await expect(items.nth(1)).toContainText(t.noText);
  await expect.poll(() => items.first().locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth), 'the picture loads under our CSP').toBeGreaterThan(0);
  await card(page).scrollIntoViewIfNeeded();
  await shot(page, 'collab-1-list');

  // The question starts on Cancel; Escape sends nothing.
  const ask = page.getByRole('alertdialog');
  const press = async (label: string, owner: string, title: string, body: string) => {
    const button = card(page).getByRole('button', { name: `${label}: @${owner}`, exact: true });
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(ask).toContainText(at(title, owner));
    await expect(ask).toContainText(body);
    await expect(ask.getByRole('button', { name: en.UiKit.cancel, exact: true })).toBeFocused();
    return button;
  };
  const yes = async () => { await page.keyboard.press('Tab'); await page.keyboard.press('Enter'); await expect(ask).toHaveCount(0); };
  const first = await press(t.accept, 'rose.and.thorn', t.acceptTitle, t.acceptBody);
  await shot(page, 'collab-2-question');
  await page.keyboard.press('Escape');
  await expect(first).toBeFocused();
  expect(meta.sent).toEqual([]);

  await press(t.accept, 'rose.and.thorn', t.acceptTitle, t.acceptBody);
  await yes();
  await expect(page.getByText(t.accepted)).toBeVisible();
  await expect(items).toHaveCount(2);
  await expect(card(page).getByRole('button', { name: t.again })).toBeFocused();
  expect(meta.sent).toEqual([{ media_id: '1', accept: true }]);

  // A refusal has our own text.
  await press(t.decline, 'studio.pune', t.declineTitle, t.declineBody);
  await yes();
  await expect(card(page).getByRole('alert')).toHaveText(t.errors.refused);
  await shot(page, 'collab-3-refused');

  // The answer is lost: the list is read again, the answer is not sent again.
  meta.invites = INVITES.slice(1);
  await press(t.decline, 'studio.pune', t.declineTitle, t.declineBody);
  await yes();
  await expect(card(page).getByRole('alert')).toHaveText(t.errors.unclear);
  expect([meta.sent.length, meta.reads]).toEqual([3, 2]);
  meta.invites = INVITES.slice(1, 2);
  await press(t.decline, 'studio.pune', t.declineTitle, t.declineBody);
  await yes();
  await expect(page.getByText(t.gone)).toBeVisible();
  await expect(items).toHaveCount(1);
  expect([meta.sent.length, meta.reads]).toEqual([4, 3]);

  meta.invites = [];
  await page.keyboard.press('Enter');
  await expect(card(page).getByRole('status')).toHaveText(t.empty);
});

test('a fault of ours does not name Instagram, and a refusal after leaving the page is a toast', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.admin);
  let release = () => {};
  const after = new Promise<void>((done) => { release = done; });
  const meta = await stub(page, { writes: [
    { status: 500, json: { error: 'Internal server error' } },
    { status: 422, json: { error: 'refused', code: 'refused' }, after },
  ] });
  await open(page);
  await card(page).getByRole('button', { name: t.show }).click();
  const accept = async () => {
    await card(page).getByRole('button', { name: `${t.accept}: @rose.and.thorn`, exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: t.accept, exact: true }).click();
  };
  await accept();
  await expect(card(page).getByRole('alert')).toHaveText(t.errors.failed);
  expect([meta.sent.length, meta.reads], 'the list is not read again').toEqual([1, 1]);
  await card(page).scrollIntoViewIfNeeded();
  await shot(page, 'collab-8-own-fault');

  await accept();
  await expect.poll(() => meta.sent.length).toBe(2);
  await page.getByRole('link', { name: 'Inbox', exact: true }).click();
  await expect(card(page)).toHaveCount(0, { timeout: 60_000 });
  release();
  await expect(page.getByText(t.errors.refused)).toBeVisible();
  await shot(page, 'collab-9-toast');
});

test('the card is gone for a member who is not an admin and while the switch is off', async ({ page }) => {
  test.setTimeout(120_000);
  await login(page, fixtures().users.agent);
  const meta = await stub(page);
  await page.goto('/instagram/home');
  await expect(page.getByText(en.Instagram.home.last7Days)).toBeVisible({ timeout: 60_000 });
  await settled(page);
  await expect(card(page)).toHaveCount(0);
  await page.context().clearCookies();
  await login(page, fixtures().users.admin);
  await page.unrouteAll();
  await stub(page, { on: false });
  await page.goto('/instagram/home');
  await expect(page.getByText(en.Instagram.home.last7Days)).toBeVisible({ timeout: 60_000 });
  await settled(page);
  await expect(card(page)).toHaveCount(0);
  expect(meta.reads).toBe(0);
});

test.describe('on a phone', () => {
  // Touch: buttons are 44px only there, 36px in a narrow window with a mouse (studio.css).
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('phone width and dark: it fits, and an account with another login sees how to connect again', async ({ page }) => {
    test.setTimeout(120_000);
    await login(page, fixtures().users.admin);
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
    await stub(page, { accounts: [account('a1', 'bloom.boutique'), account('a2', 'bloom.studio', 'instagram_login')] });
    await open(page);
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await card(page).getByRole('button', { name: t.show }).tap();
    await expect(card(page).getByRole('listitem')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling').toBe(true);
    for (const button of await card(page).getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    await card(page).evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await shot(page, 'collab-4-phone-dark');
    await expect(card(page).getByText(t.errors.other_login)).toBeVisible();
    await expect(card(page).getByRole('link', { name: t.openSettings })).toHaveAttribute('href', '/settings?tab=instagram');
    await card(page).getByText(t.errors.other_login).scrollIntoViewIfNeeded();
    await shot(page, 'collab-5-phone-other-login');
  });
});

test('Arabic: the card mirrors and names keep their direction', async ({ page }) => {
  test.setTimeout(120_000);
  await login(page, fixtures().users.admin);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);
  await stub(page);
  const tr = ar.Instagram.collabInvites;
  await open(page);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await card(page).getByRole('button', { name: tr.show }).click();
  const owner = card(page).getByText('@rose.and.thorn', { exact: true });
  await expect(owner).toHaveAttribute('dir', 'ltr');
  // The picture stands at the start of its row, which is the right side here.
  const box = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!;
  expect((await box(card(page).getByRole('listitem').first().locator('img'))).x).toBeGreaterThan((await box(owner)).x);
  // An English text keeps its direction and still stands under its owner.
  const right = async (locator: ReturnType<Page['locator']>) => { const { x, width } = await box(locator); return x + width; };
  expect(Math.abs(await right(card(page).getByText('Behind the scenes')) - await right(card(page).getByText('@studio.pune', { exact: true })))).toBeLessThan(3);
  await card(page).scrollIntoViewIfNeeded();
  await shot(page, 'collab-6-arabic');
  await card(page).getByRole('button', { name: `${tr.accept}: @rose.and.thorn`, exact: true }).click();
  await expect(page.getByRole('alertdialog')).toContainText(tr.acceptBody);
  await shot(page, 'collab-7-arabic-question');
});
