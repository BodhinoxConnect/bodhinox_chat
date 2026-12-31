import { expect, test, type Page } from '@playwright/test';
import ar from '../messages/ar.json';
import en from '../messages/en.json';
import { fixtures, login, settled } from './fixtures';
import { withDb } from './journeys';

// A06 (107): the window of a number's WhatsApp username. WHATSAPP_USERNAME_ENABLED is set in scripts/e2e-server.cjs; the browser's
// requests to the username route are answered here, so Meta is never asked. The route itself: username.integration.test.ts.
const t = en.whatsappNumbers.username;
type View = { username: string | null; state: string | null; managed_in_app: boolean; suggestions: string[] };
type Answer = { status: number; json: object; after?: Promise<void> } | 'lost';

let numberId = '';
test.beforeAll(async () => {
  const { accountA, users, runId } = fixtures();
  numberId = await withDb(async (db) => (await db.query(
    "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name) VALUES($1,$2,$3,'unused','connected','Bloom Boutique') RETURNING id",
    [accountA, users.owner.id, `e2euname${runId}${Date.now()}`])).rows[0].id as string);
});
test.afterAll(async () => { if (numberId) await withDb((db) => db.query('DELETE FROM whatsapp_config WHERE id=$1', [numberId])); });

/** For the pictures someone looks at: E2E_SHOTS names a folder. */
const shot = (page: Page, name: string) => (process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' }) : null);
const at = (text: string, username: string) => text.replace('{username}', `\u2066@${username}\u2069`);

/** `view` is what a read answers; `writes` the answers to changes in turn; `sent` what the browser asked for. */
async function stub(page: Page, view: Partial<View> = {}, writes: Answer[] = []) {
  const meta = { view: { username: null, state: 'none', managed_in_app: false, suggestions: ['bloom.boutique', 'bloom_boutique_pune'], ...view } as View, writes, sent: [] as unknown[], reads: 0 };
  await page.route('**/api/whatsapp/numbers/*/username', async (route) => {
    if (route.request().method() === 'GET') {
      meta.reads += 1;
      return route.fulfill({ json: meta.view });
    }
    meta.sent.push(route.request().postDataJSON());
    const answer = meta.writes.shift()!;
    if (answer === 'lost') return route.abort('connectionreset');
    await answer.after;
    return route.fulfill({ status: answer.status, json: answer.json });
  });
  return meta;
}

const menu = (page: Page) => page.locator(`[data-number-menu="${numberId}"] button`);
const sheet = (page: Page) => page.locator('[data-support-area="settings.whatsapp-username"]');

/** Opens the window from the number's menu with the keyboard only. */
async function openByKeyboard(page: Page, label: string = t.menu) {
  await page.goto('/settings?tab=whatsapp');
  await expect(menu(page)).toBeVisible({ timeout: 60_000 });
  await settled(page);
  await menu(page).focus();
  await page.keyboard.press('Enter');
  const item = page.getByRole('menuitem', { name: label, exact: true });
  await expect(item).toBeVisible();
  for (let i = 0; i < 6 && !(await item.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(sheet(page)).toBeVisible();
}

test('an admin reserves a username with the keyboard only', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.admin);
  const meta = await stub(page, {}, [
    { status: 422, json: { error: 'taken', code: 'taken' } },
    'lost',
    { status: 200, json: { username: 'bloom_boutique_pune', state: 'reserved', managed_in_app: false, suggestions: [] } },
  ]);
  await openByKeyboard(page);
  const window = sheet(page);
  await expect(window.getByText(t.none)).toBeVisible();
  for (const line of Object.values(t.guide)) await expect(window.getByText(line, { exact: true })).toBeAttached();
  await shot(page, 'username-1-none');

  // The rules speak up while typing; nothing is sent.
  const field = window.getByLabel(t.field, { exact: true });
  await field.focus();
  await page.keyboard.type('bloom shop');
  await expect(window.getByText(t.problems.characters)).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(field).toBeFocused();
  expect(meta.sent).toEqual([]);

  // The question starts on Cancel. A refusal has our own text.
  const ask = page.getByRole('alertdialog');
  const send = async (name: string) => {
    await field.fill(name);
    await page.keyboard.press('Enter');
    await expect(ask).toContainText(t.confirmBody);
    await expect(ask.getByRole('button', { name: en.UiKit.cancel, exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(ask.getByRole('button', { name: t.confirm, exact: true })).toBeFocused();
  };
  await send('@Bloom.Shop');
  await shot(page, 'username-2-question');
  await page.keyboard.press('Enter');
  await expect(window.getByRole('alert')).toHaveText(t.errors.taken);
  await shot(page, 'username-3-taken');
  expect(meta.sent).toEqual([{ username: 'bloom.shop' }]);

  // The answer is lost: the name is read again, not sent again.
  const reads = meta.reads;
  await send('bloom.lost');
  await page.keyboard.press('Enter');
  await expect(window.getByRole('alert')).toHaveText(t.errors.unclear);
  expect(meta.sent).toHaveLength(2);
  expect(meta.reads).toBe(reads + 1);

  // A suggestion fills the field.
  await window.getByRole('button', { name: '@bloom_boutique_pune' }).focus();
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue('bloom_boutique_pune');
  await field.focus();
  await page.keyboard.press('Enter');
  await expect(ask).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByText(at(t.savedReserved, 'bloom_boutique_pune'))).toBeVisible();
  await expect(window.getByText(t.reservedHint)).toBeVisible();
  await expect(window.getByRole('alert')).toHaveCount(0);
  expect(meta.sent[2]).toEqual({ username: 'bloom_boutique_pune' });

  await page.keyboard.press('Escape');
  await expect(window).toHaveCount(0);
  await expect(menu(page)).toBeFocused();
});

test('a reserved name has its own question, a fault of ours does not name WhatsApp, and a refusal after closing is a toast', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.admin);
  let release = () => {};
  const after = new Promise<void>((done) => { release = done; });
  const meta = await stub(page, { username: 'bloom.shop', state: 'reserved' }, [
    { status: 500, json: { error: 'Internal server error' } },
    { status: 422, json: { error: 'other_reserved', code: 'other_reserved' }, after },
  ]);
  await openByKeyboard(page);
  const ask = page.getByRole('alertdialog');
  const send = async () => {
    await sheet(page).getByLabel(t.field, { exact: true }).fill('bloom.boutique');
    await page.keyboard.press('Enter');
    await expect(ask).toContainText(at(t.confirmBodyReserved, 'bloom.shop'));
    await expect(ask).not.toContainText(t.confirmBody);
  };
  await send();
  // The development server mounts the window twice, so it may have read twice.
  const { reads } = meta;
  await shot(page, 'username-9-reserved-question');
  await ask.getByRole('button', { name: t.confirm, exact: true }).click();
  await expect(sheet(page).getByRole('alert')).toHaveText(t.errors.failed);
  expect([meta.sent.length, meta.reads], 'the name is not read again').toEqual([1, reads]);
  await shot(page, 'username-10-own-fault');

  await send();
  await ask.getByRole('button', { name: t.confirm, exact: true }).click();
  await expect.poll(() => meta.sent.length).toBe(2);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  release();
  await expect(page.getByText(t.errors.other_reserved)).toBeVisible();
  await shot(page, 'username-11-toast');
});

test.describe('on a phone', () => {
  // Touch: buttons are 44px only there, 36px in a narrow window with a mouse (studio.css).
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('phone width and dark: the longest name fits, a number in the phone app shows only the hint, a member reads', async ({ page }) => {
    test.setTimeout(180_000);
    await login(page, fixtures().users.admin);
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
    const long = 'bloom_boutique.pune_handmade_gifts1'; // 35 characters
    const meta = await stub(page, { username: long, state: 'active', suggestions: [long.replace('1', '2'), 'bloom'] });
    await openByKeyboard(page);
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    const name = sheet(page).getByText(`@${long}`, { exact: true });
    await expect(name).toBeVisible();
    expect(await name.evaluate((el) => { const row = el.closest('.truncate')!; return row.scrollWidth <= row.clientWidth && row.scrollHeight <= row.clientHeight; }), 'the whole name is readable').toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling').toBe(true);
    for (const button of await sheet(page).locator('form button, form input').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    await shot(page, 'username-4-phone-dark');
    await page.keyboard.press('Escape');

    Object.assign(meta.view, { managed_in_app: true, username: null, state: null, suggestions: [] });
    await openByKeyboard(page);
    await expect(sheet(page).getByText(t.phoneApp)).toBeVisible();
    await expect(sheet(page).locator('form')).toHaveCount(0);
    await expect(sheet(page).getByText(t.guide.title)).toHaveCount(0);
    await shot(page, 'username-5-phone-app');

    await page.context().clearCookies();
    await login(page, fixtures().users.agent);
    Object.assign(meta.view, { managed_in_app: false, username: 'bloom.shop', state: 'active' });
    await openByKeyboard(page);
    await expect(sheet(page).getByText(t.adminsOnly)).toBeVisible();
    await expect(sheet(page).locator('form')).toHaveCount(0);
    await shot(page, 'username-6-member');
  });
});

test('Arabic: the window mirrors and names keep their direction', async ({ page }) => {
  test.setTimeout(120_000);
  await login(page, fixtures().users.admin);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);
  await stub(page, { username: 'bloom.shop', state: 'reserved' });
  const tr = ar.whatsappNumbers.username;
  await openByKeyboard(page, tr.menu);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(sheet(page).getByText(tr.reservedHint)).toBeVisible();
  await expect(sheet(page)).toHaveAttribute('data-side', 'left');
  await expect(sheet(page).getByText('@bloom.shop', { exact: true })).toHaveAttribute('dir', 'ltr');
  // At the start of its row, which is the right side here.
  expect(await sheet(page).getByText('@bloom.shop', { exact: true }).evaluate((el) =>
    el.closest('[data-slot="grouped-row"]')!.getBoundingClientRect().right - el.getBoundingClientRect().right)).toBeLessThan(30);
  await shot(page, 'username-7-arabic');
  await sheet(page).getByLabel(tr.field, { exact: true }).fill('bloom.boutique');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alertdialog')).toContainText(at(tr.confirmBodyReserved, 'bloom.shop'));
  await shot(page, 'username-8-arabic-question');
});
