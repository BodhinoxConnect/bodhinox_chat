import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { login, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp, pickOption } from './ui';

// A07 (152, 172): put contacts away and bring them back, one and many, and add many to a sequence after seeing who will join.
// The switches are set in scripts/e2e-server.cjs.
const t = en.Contacts.archive;
const s = en.Contacts.bulkSequence;
let shop: Workspace;
let home: Workspace;
let viewer: SeededUser;
let sequence = '';
let paused = '';

/** Pictures only where E2E_SHOTS names a folder, outside the project: the dev server watches the project. */
const shot = async (page: Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' });
};
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
const rows = (page: Page) => page.locator('[data-contact-row]');
const tick = (page: Page, name: string) => page.getByRole('checkbox', { name: `Select ${name}`, exact: true });
const idOf = (name: string) => withDb(async (db) => (await db.query<{ id: string }>('SELECT id FROM contacts WHERE account_id=$1 AND name=$2', [shop.accountId, name])).rows[0].id);
const archivedNames = () => withDb(async (db) => (await db.query<{ name: string }>('SELECT name FROM contacts WHERE account_id=$1 AND archived_at IS NOT NULL ORDER BY name', [shop.accountId])).rows.map((r) => r.name));
const inSequence = (id: string) => withDb(async (db) => (await db.query<{ name: string; status: string }>(`SELECT c.name, x.status FROM sequence_subscriptions x JOIN contacts c ON c.id=x.contact_id
  WHERE x.account_id=$1 AND x.sequence_id=$2 ORDER BY c.name`, [shop.accountId, id])).rows.map((r) => `${r.name}: ${r.status}`));
async function open(page: Page, user: SeededUser, path = '/contacts') {
  // next dev's own badge sits on top of the page at phone width. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  await login(page, user);
  await page.goto(path);
}
const more = (page: Page) => page.getByRole('toolbar').getByRole('button', { name: 'More actions' });
/** The archived contacts, through the Filters panel. */
async function showArchived(page: Page) {
  await page.getByRole('button', { name: /^Filters/ }).click();
  await page.getByRole('button', { name: t.view, exact: true }).click();
  await page.getByRole('button', { name: t.archived, exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-active-filters]')).toContainText(t.archived);
}

test.describe('archive and many into a sequence', () => {
  test.use({ actionTimeout: 60_000 });
  test.beforeEach(async () => {
    test.slow();
    shop = await seedWorkspace('contact-archive');
    home = await seedWorkspace('archive-viewer');
    viewer = home.owner;
    await withDb(async (db) => {
      await db.query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'viewer',now()-interval '1 day')", [shop.accountId, viewer.id]);
      await db.query(`INSERT INTO contacts(account_id,user_id,name,phone,created_at)
        SELECT $1,$2,'Person '||n,'9198711'||lpad(n::text,5,'0'),now() - n * interval '1 minute' FROM generate_series(1,8) n`, [shop.accountId, shop.owner.id]);
      const make = async (name: string, status: string) => (await db.query<{ id: string }>(
        "INSERT INTO sequences(account_id,channel,name,status) VALUES($1,'whatsapp',$2,$3) RETURNING id", [shop.accountId, name, status])).rows[0].id;
      sequence = await make('Welcome', 'active');
      paused = await make('Winter offers', 'paused');
      await make('Old one', 'archived');
      await db.query("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit) VALUES($1,$2,0,2,'days')", [shop.accountId, sequence]);
      await db.query(`INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id,status) SELECT $1,$2,id,'active' FROM contacts WHERE account_id=$1 AND name='Person 1'`, [shop.accountId, sequence]);
    });
  });
  test.afterEach(() => removeWorkspaces([shop.accountId, home.accountId], [shop.owner.id, viewer.id]));

  test('one contact: the window says what ends, the page says who did it, and restoring starts nothing', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const id = await idOf('Person 1');
    await open(page, shop.owner, `/contacts/${id}`);
    const bar = page.locator('[data-archived-bar]');
    const menu = page.locator('[data-support-area="contacts.profile.header"]').getByRole('button', { name: 'More actions' });
    await expect(menu).toBeVisible({ timeout: 90_000 });
    await expect(bar).toHaveCount(0);
    await menu.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: t.archive, exact: true }).focus();
    await page.keyboard.press('Enter');
    const ask = page.getByRole('alertdialog');
    await expect(ask).toHaveAccessibleName('Archive 1 contact?');
    await expect(ask).toContainText(t.body);
    await shot(page, 'archive-one-ask');
    await page.keyboard.press('Escape');
    await expect(ask).toBeHidden();
    expect(await archivedNames()).toEqual([]);

    await menu.click();
    await page.getByRole('menuitem', { name: t.archive, exact: true }).click();
    await confirmInApp(page, t.archive);
    await expect(bar).toContainText(/^Archived on .+ by E2E contact-archive/);
    await expect(bar).toContainText(t.hint);
    expect(await archivedNames()).toEqual(['Person 1']);
    expect(await inSequence(sequence)).toEqual(['Person 1: unsubscribed']);
    await shot(page, 'archive-one-bar');

    // Out of the table; the page itself still opens and brings the contact back.
    await page.goto('/contacts');
    await expect(rows(page)).toHaveCount(7, { timeout: 90_000 });
    await page.goto(`/contacts/${id}`);
    await bar.getByRole('button', { name: t.restore, exact: true }).click({ timeout: 90_000 });
    await expect(page.getByText(t.restored)).toBeVisible();
    await expect(bar).toHaveCount(0);
    expect(await archivedNames()).toEqual([]);
    expect(await inSequence(sequence)).toEqual(['Person 1: unsubscribed']);
  });

  test('many: archive, see and export only those, restore', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, shop.owner);
    await tick(page, 'Person 2').click({ timeout: 90_000 });
    await tick(page, 'Person 3').click();
    await more(page).click();
    await shot(page, 'bulk-menu');
    await page.getByRole('menuitem', { name: t.archive, exact: true }).click();
    await expect(page.getByRole('alertdialog')).toHaveAccessibleName('Archive 2 contacts?');
    await shot(page, 'archive-many-ask');
    await confirmInApp(page, t.archive);
    await expect(page.getByText('Done for 2 contacts.')).toBeVisible();
    await expect(rows(page)).toHaveCount(6);
    expect(await archivedNames()).toEqual(['Person 2', 'Person 3']);

    // From the row's own menu too.
    await page.getByRole('button', { name: 'Actions for Person 4' }).click();
    await page.getByRole('menuitem', { name: t.archive, exact: true }).click();
    await confirmInApp(page, t.archive);
    await expect(rows(page)).toHaveCount(5);

    await showArchived(page);
    await expect(rows(page)).toHaveCount(3);
    await expect(page.locator('[data-views-menu]')).toHaveCount(0);
    await shot(page, 'archived-view');
    await page.locator('[data-support-area="contacts.toolbar"]').getByRole('button', { name: 'More', exact: true }).click();
    const waiting = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: t.exportAll }).click();
    const csv = fs.readFileSync((await (await waiting).path())!, 'utf8');
    expect([2, 3, 4].every((n) => csv.includes(`Person ${n}`))).toBe(true);
    expect(csv).not.toContain('Person 5');

    await page.getByRole('checkbox', { name: 'Select all contacts on this page' }).click();
    await more(page).click();
    // Nobody here can join a sequence, and they are archived already.
    await expect(page.getByRole('menuitem', { name: 'Set a custom field' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: s.action })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: t.archive, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await tick(page, 'Person 4').click();
    await shot(page, 'archived-selected');
    await page.getByRole('toolbar').getByRole('button', { name: t.restore, exact: true }).click();
    await expect(page.getByRole('alertdialog')).toContainText(t.restoreBody);
    await confirmInApp(page, t.restore);
    await expect(rows(page)).toHaveCount(1);
    expect(await archivedNames()).toEqual(['Person 4']);
    // In the list the open contact shows beside it; restored there, it leaves the archived ones and stays open.
    await page.getByRole('radio', { name: 'List' }).click();
    await rows(page).getByRole('link').click();
    const panel = page.locator('[data-contact-detail]');
    await expect(panel.locator('[data-archived-bar]')).toBeVisible();
    await shot(page, 'archived-panel');
    await panel.locator('[data-archived-bar]').getByRole('button', { name: t.restore }).click();
    await expect(rows(page)).toHaveCount(0);
    await expect(panel.getByRole('heading', { name: 'Person 4' })).toBeVisible();
    await expect(panel.locator('[data-archived-bar]')).toHaveCount(0);
    await page.getByRole('button', { name: `Clear: ${t.archived}` }).click();
    await expect(rows(page)).toHaveCount(8);
  });

  test('many into a sequence: who joins and who is left out, a double press adds once, and a lost answer is safe', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withDb(async (db) => {
      await db.query("UPDATE contacts SET blocked_at=now() WHERE account_id=$1 AND name='Person 2'", [shop.accountId]);
      await db.query("UPDATE contacts SET opted_out_at=now() WHERE account_id=$1 AND name IN ('Person 3','Person 4')", [shop.accountId]);
    });
    await open(page, shop.owner);
    await page.getByRole('checkbox', { name: 'Select all contacts on this page' }).click({ timeout: 90_000 });
    await more(page).click();
    await page.getByRole('menuitem', { name: s.action }).click();
    const window = page.getByRole('dialog', { name: s.action });
    const count = window.locator('[data-sequence-count]');
    await expect(window).toContainText('8 contacts');
    const go = window.getByRole('button', { name: /^Add/ });
    await expect(go).toBeDisabled();
    const select = window.getByRole('combobox');
    await expect(select).toBeEnabled({ timeout: 90_000 });
    await select.click();
    await expect(page.getByRole('option')).toHaveCount(2); // Not the archived one.
    await page.getByRole('option', { name: 'Winter offers (WhatsApp)' }).click();
    await expect(count).toContainText('5 contacts will join');
    await expect(count).toContainText(s.notRunning);
    await shot(page, 'sequence-paused');
    await pickOption(page, select, 'Welcome (WhatsApp)');
    await expect(count).toContainText('4 contacts will join');
    await expect(count).not.toContainText(s.notRunning);
    await expect(count).toContainText('4 contacts are left out');
    for (const [reason, n] of [['blocked', 1], ['opted_out', 2], ['joined_before', 1]] as const)
      await expect(count.locator(`[data-left-out="${reason}"]`)).toHaveText(`${s.reasons[reason]}${n}`);
    await expect(count.locator('[data-left-out]')).toHaveCount(3);
    await shot(page, 'sequence-count');
    expect(await inSequence(sequence)).toEqual(['Person 1: active']);

    // The server adds them, but its answer is lost: the window says so and counts again.
    let posts = 0;
    await page.route('**/api/contacts/bulk', async (route) => {
      const { action } = route.request().postDataJSON() as { action: { preview?: true } };
      if (action.preview) return route.continue();
      posts += 1;
      await route.fetch();
      await route.abort();
    });
    await go.dblclick();
    await expect(window.getByRole('alert')).toContainText(s.failed);
    await expect(count).toContainText('Nobody will join');
    await expect(count.locator('[data-left-out="joined_before"]')).toHaveText(`${s.reasons.joined_before}5`);
    await expect(go).toBeDisabled();
    expect(posts).toBe(1);
    expect(await inSequence(sequence)).toEqual([1, 5, 6, 7, 8].map((n) => `Person ${n}: active`));
    await shot(page, 'sequence-lost-answer');
    await page.unroute('**/api/contacts/bulk');

    await pickOption(page, select, 'Winter offers (WhatsApp)');
    await expect(window.getByRole('alert')).toHaveCount(0);
    await window.getByRole('button', { name: 'Add 5 contacts' }).click();
    await expect(window).toBeHidden();
    await expect(page.getByText('5 contacts added to Winter offers')).toBeVisible();
    await expect(page.getByRole('toolbar')).toHaveCount(0);
    // The button is gone; the keyboard goes on at the list.
    await expect(page.locator('[data-contact-list] :focus')).toHaveCount(1);
    expect((await inSequence(paused)).length).toBe(5);
  });

  test('a sequence takes no more than 5,000, and a changed number is counted again', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    let total = 5001;
    await page.route('**/api/contacts/bulk/view?*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json() as object), total } });
    });
    await open(page, shop.owner);
    const start = async () => {
      await page.getByRole('checkbox', { name: 'Select all contacts on this page' }).click({ timeout: 90_000 });
      await page.getByRole('button', { name: /^Select all .* matching contacts$/ }).click();
      await more(page).click();
      await page.getByRole('menuitem', { name: s.action }).click();
    };
    await start();
    const window = page.getByRole('dialog', { name: s.action });
    await expect(window.getByRole('alert')).toContainText('at most 5,000 contacts');
    await expect(window.getByRole('combobox')).toHaveCount(0);
    await shot(page, 'sequence-too-many');
    await window.getByRole('button', { name: 'Cancel' }).click();

    total = 9;
    await page.reload();
    await start();
    await pickOption(page, window.getByRole('combobox'), 'Welcome (WhatsApp)');
    await expect(page.getByText(en.Contacts.page.bulkCountChanged)).toBeVisible();
    await expect(window).toBeHidden();
    expect(await inSequence(sequence)).toEqual(['Person 1: active']);
  });

  test('a viewer reads the bar without a button', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withDb((db) => db.query("UPDATE contacts SET archived_at=now(), archived_by=$2, blocked_at=now() WHERE account_id=$1 AND name='Person 1'", [shop.accountId, shop.owner.id]));
    await open(page, viewer, `/contacts/${await idOf('Person 1')}`);
    const bar = page.locator('[data-archived-bar]');
    await expect(bar).toContainText('Archived on', { timeout: 90_000 });
    // Blocked: a message does not bring this one back.
    await expect(bar).not.toContainText(t.hint);
    await expect(bar.getByRole('button')).toHaveCount(0);
  });

  test('switched off: no button, no filter, no bar', async ({ page }) => {
    // The server sends no flag while a switch is off (route.test.ts, contacts-redesign.integration.test.ts); the browser learns them from nowhere else.
    for (const url of ['**/api/account/preferences/contacts-columns', /\/api\/contacts\/[0-9a-f-]{36}$/]) await page.route(url, async (route) => {
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      delete body.contact_archive;
      delete body.contact_bulk_sequence;
      await route.fulfill({ response, json: body });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, shop.owner);
    await tick(page, 'Person 2').click({ timeout: 90_000 });
    await more(page).click();
    await expect(page.getByRole('menuitem', { name: 'Set a custom field' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: s.action })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: t.archive, exact: true })).toHaveCount(0);
    await shot(page, 'off');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Actions for Person 3' }).click();
    await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: t.archive, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Filters/ }).click();
    await expect(page.getByRole('button', { name: 'Consent', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: t.view, exact: true })).toHaveCount(0);
    await withDb((db) => db.query("UPDATE contacts SET archived_at=now() WHERE account_id=$1 AND name='Person 1'", [shop.accountId]));
    await page.goto(`/contacts/${await idOf('Person 1')}`);
    await expect(page.getByRole('heading', { name: 'Person 1' })).toBeVisible({ timeout: 90_000 });
    await expect(page.locator('[data-archived-bar]')).toHaveCount(0);
  });

  test('a phone, dark and right to left', async ({ page }) => {
    await withDb((db) => db.query("UPDATE contacts SET archived_at=now(), archived_by=$2 WHERE account_id=$1 AND name IN ('Person 1','Person 2')", [shop.accountId, shop.owner.id]));
    const id = await idOf('Person 1');
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, shop.owner);
    await tick(page, 'Person 3').click({ timeout: 90_000 });
    await noSideScroll(page);
    await shot(page, 'phone-selected');
    await more(page).click();
    await page.getByRole('menuitem', { name: s.action }).click();
    await pickOption(page, page.getByRole('dialog').getByRole('combobox'), 'Welcome (WhatsApp)');
    await expect(page.getByRole('dialog')).toContainText('1 contact will join');
    await noSideScroll(page);
    await shot(page, 'phone-sequence');

    await page.route('**/api/account/locale', (route) => route.fulfill({
      json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
    }));
    await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
    await page.goto(`/contacts/${id}`);
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('[data-archived-bar]').getByRole('button')).toBeVisible({ timeout: 90_000 });
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-bar');
    await page.goto('/contacts');
    await rows(page).first().getByRole('checkbox').click({ timeout: 90_000 });
    await page.getByRole('toolbar').getByRole('button').last().waitFor();
    await page.getByRole('toolbar').locator('button[aria-haspopup="menu"]').last().click();
    await page.getByRole('menuitem').last().click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-ask');
    await page.getByRole('alertdialog').getByRole('button').first().click();
    await page.getByRole('toolbar').locator('button[aria-haspopup="menu"]').last().click();
    await page.getByRole('menuitem').nth(-2).click();
    const window = page.getByRole('dialog');
    await window.getByRole('combobox').click();
    await page.getByRole('option').last().click();
    await expect(window.locator('[data-sequence-count]')).toContainText('ستنضم جهة اتصال واحدة');
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-sequence');
  });
});
