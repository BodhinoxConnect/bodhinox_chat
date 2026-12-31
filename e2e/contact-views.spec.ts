import { expect, test, type Locator, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp } from './ui';

// A07 (176): the member's saved views of the contact table and the remembered sort. The switch is set in scripts/e2e-server.cjs.
const t = en.Contacts.views;
const saved = en.Inbox.savedFilters;
const COUNT = 30;
let shop: Workspace;
let list = '';

/** Pictures only where E2E_SHOTS names a folder, outside the project: the dev server watches the project. */
const shot = async (page: Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' });
};
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
/** Goes to a control with the Tab key alone, as a keyboard user does. */
async function tabTo(page: Page, target: Locator, key = 'Tab') {
  await expect(target).toBeVisible();
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  throw new Error('The control cannot be reached with the Tab key');
}
const menu = (page: Page) => page.locator('[data-views-menu]');
const rows = (page: Page) => page.locator('[data-contact-row]');
const nameHead = (page: Page) => page.getByRole('columnheader', { name: 'Name', exact: true });
/** Opens the menu and goes to the item with the arrow keys. */
async function choose(page: Page, item: string) {
  await tabTo(page, menu(page));
  await page.keyboard.press('Enter');
  const wanted = page.getByRole('menuitem', { name: item, exact: true }).or(page.getByRole('menuitemradio', { name: item, exact: true }));
  await expect(wanted).toBeVisible();
  for (let i = 0; i < 12 && !(await wanted.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown');
  await expect(wanted).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(wanted).toBeHidden();
}
const stored = () => withDb(async (db) => (await db.query<{ name: string; view: Record<string, unknown> }>(
  'SELECT name, view FROM contact_views WHERE account_id = $1 ORDER BY position', [shop.accountId])).rows);
const seedView = (name: string, filters: object, position: number) => withDb((db) => db.query(
  'INSERT INTO contact_views(account_id,user_id,name,view,position) VALUES($1,$2,$3,$4,$5)', [shop.accountId, shop.owner.id, name,
    JSON.stringify({ filters, sort: { key: 'name', dir: 'asc' }, columns: ['tags', 'owner'], layout: 'table' }), position]));
async function open(page: Page, path = '/contacts') {
  // next dev's own badge sits on top of the page at phone width. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  await login(page, shop.owner);
  await page.goto(path);
  await expect(rows(page).first()).toBeVisible({ timeout: 90_000 });
}

test.describe('saved views of the contact table', () => {
  test.use({ actionTimeout: 60_000 });
  test.beforeEach(async () => {
    shop = await seedWorkspace('contact-views');
    await withDb(async (db) => {
      await db.query(`INSERT INTO contacts(account_id,user_id,name,phone,created_at)
        SELECT $1,$2,'Person '||lpad(n::text,2,'0'),'9198765'||lpad(n::text,5,'0'),now() - n * interval '1 minute' FROM generate_series(1,$3::int) n`, [shop.accountId, shop.owner.id, COUNT]);
      list = (await db.query<{ id: string }>("INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,'Regulars') RETURNING id", [shop.accountId, shop.owner.id])).rows[0].id;
      await db.query("INSERT INTO contact_list_members(account_id,list_id,contact_id) SELECT $1,$2,id FROM contacts WHERE account_id=$1 AND name IN ('Person 03','Person 04','Person 05')", [shop.accountId, list]);
    });
  });
  test.afterEach(() => removeWorkspaces([shop.accountId], [shop.owner.id]));

  test('with the keyboard only: save, open, change, rename, order and delete; a reload keeps the sort', async ({ page }) => {
    test.slow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, `/contacts?list=${list}`);
    await expect(rows(page)).toHaveCount(3);

    // Newest first, then by name from Z: this press is what the browser remembers.
    await tabTo(page, nameHead(page).getByRole('button'));
    await page.keyboard.press('Enter');
    await expect(nameHead(page)).toHaveAttribute('aria-sort', 'ascending');
    await expect(rows(page)).toHaveCount(3); // The heading is drawn anew with the rows.
    await tabTo(page, nameHead(page).getByRole('button'));
    await page.keyboard.press('Enter');
    await expect(nameHead(page)).toHaveAttribute('aria-sort', 'descending');

    await page.getByRole('searchbox').focus();
    await page.keyboard.type('Person');
    await choose(page, t.saveAsNew);
    const window = page.getByRole('dialog');
    await expect(window.getByLabel(saved.nameLabel)).toBeFocused();
    await expect(window.getByText(t.searchNotKept)).toBeVisible();
    await shot(page, 'save');
    await page.keyboard.type('Morning');
    await page.keyboard.press('Enter');
    await expect(window).toBeHidden();
    await expect(menu(page)).toHaveAccessibleName(`${saved.dialogTitle}: Morning`);
    const [first] = await stored();
    expect(first).toEqual({ name: 'Morning', view: { filters: { listId: list }, sort: { key: 'name', dir: 'desc' }, columns: ['channels', 'tags', 'owner', 'city', 'lastSeen'], layout: 'table' } });

    // A reload: the usual table, still by name from Z.
    await page.goto('/contacts');
    await expect(rows(page)).toHaveCount(25);
    await expect(nameHead(page)).toHaveAttribute('aria-sort', 'descending');
    await expect(rows(page).first()).toContainText('Person 30');
    await expect(menu(page)).toHaveAccessibleName(saved.dialogTitle);

    // The view brings its people back. Another column in it is the view's, never the member's usual one.
    await choose(page, 'Morning');
    await expect(rows(page)).toHaveCount(3);
    await expect(rows(page).first()).toContainText('Person 05');
    let usualSaved = 0;
    page.on('request', (request) => { if (request.method() === 'PUT' && request.url().includes('contacts-columns')) usualSaved += 1; });
    const cityHead = page.getByRole('columnheader', { name: 'City', exact: true });
    await tabTo(page, page.getByRole('button', { name: 'View', exact: true }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Columns' })).toBeVisible();
    for (let i = 0; i < 4 && !(await page.getByRole('menuitem', { name: 'Columns' }).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    const city = page.getByRole('menuitemcheckbox', { name: 'City' });
    await expect(city).toBeVisible();
    for (let i = 0; i < 8 && !(await city.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(cityHead).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(menu(page)).toHaveAccessibleName(`${saved.dialogTitle}: Morning, ${t.edited}`);
    await shot(page, 'edited');
    await choose(page, en.Contacts.detailView.saveChangesBtn);
    await expect(menu(page)).toHaveAccessibleName(`${saved.dialogTitle}: Morning`);
    expect((await stored())[0].view.columns).toEqual(['channels', 'tags', 'owner', 'lastSeen']);
    await choose(page, 'All contacts');
    await expect(rows(page)).toHaveCount(25);
    await expect(cityHead).toBeVisible();
    expect(usualSaved).toBe(0);

    await choose(page, t.saveAsNew);
    await expect(window.getByLabel(saved.nameLabel)).toBeFocused();
    await expect(window.locator('[data-view-search-hint]')).toHaveCount(0);
    await page.keyboard.type('Everybody');
    await page.keyboard.press('Enter');
    await expect(window).toBeHidden();

    await choose(page, saved.manage);
    const names = () => window.getByRole('textbox').evaluateAll((all) => all.map((one) => (one as HTMLInputElement).value));
    await expect.poll(names).toEqual(['Morning', 'Everybody']);
    await tabTo(page, window.getByRole('textbox', { name: 'Rename view Everybody' }));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Everyone');
    await page.keyboard.press('Enter');
    const renamed = window.getByRole('textbox', { name: 'Rename view Everyone' });
    await expect(renamed).toBeFocused();
    await expect(menu(page)).toContainText('Everyone');
    await tabTo(page, window.getByRole('button', { name: 'Move Everyone up' }));
    await page.keyboard.press('Enter');
    await expect.poll(names).toEqual(['Everyone', 'Morning']);
    await expect.poll(async () => (await stored()).map((one) => one.name)).toEqual(['Everyone', 'Morning']);
    await shot(page, 'manage');

    await tabTo(page, window.getByRole('button', { name: 'Delete view Morning' }));
    await page.keyboard.press('Enter');
    const ask = page.getByRole('alertdialog');
    await expect(ask).toContainText('Morning');
    await tabTo(page, ask.getByRole('button', { name: saved.deleteConfirm, exact: true }));
    await page.keyboard.press('Enter');
    await expect.poll(names).toEqual(['Everyone']);
    expect((await stored()).map((one) => one.name)).toEqual(['Everyone']);
    // The keyboard is still in the window, so Escape closes it.
    await expect(ask).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(window).toBeHidden();
    await expect(menu(page)).toHaveAccessibleName(`${saved.dialogTitle}: Everyone`);
  });

  test('a deleted tag in a view: a note, and one more question before everybody is chosen; an owner who left has a name', async ({ page }) => {
    test.slow();
    const tag = await withDb(async (db) => {
      const id = (await db.query<{ id: string }>("INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,'VIP','#2563eb') RETURNING id", [shop.accountId, shop.owner.id])).rows[0].id;
      await db.query("INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT $1,id,$2 FROM contacts WHERE account_id=$1 AND name='Person 07'", [shop.accountId, id]);
      return id;
    });
    await seedView('VIP people', { tagIds: [tag] }, 0);
    await seedView('Old colleague', { ownerId: '11111111-1111-4111-8111-111111111111' }, 1);
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    const pick = async (name: string) => {
      await menu(page).click();
      await page.getByRole('menuitemradio', { name, exact: true }).click();
    };
    await pick('VIP people');
    await expect(rows(page)).toHaveCount(1);
    await expect(page.locator('[data-view-notes]')).toHaveCount(0);
    await pick('Old colleague');
    await expect(page.locator('[data-active-filters]')).toContainText('Owner: Former member');
    await pick('All contacts');

    await withDb((db) => db.query('DELETE FROM tags WHERE id = $1', [tag]));
    // Opening the menu reads the views again; the page still knows the tag.
    const read = page.waitForResponse((response) => response.url().endsWith('/api/contacts/views'));
    await menu(page).click();
    await read;
    await page.getByRole('menuitemradio', { name: 'VIP people', exact: true }).click();
    const note = page.locator('[data-view-notes]');
    await expect(note).toHaveText(t.notes.tags);
    await expect(rows(page)).toHaveCount(25);
    await shot(page, 'deleted-tag');

    const everybody = page.getByRole('button', { name: `Select all ${COUNT} matching contacts` });
    await page.getByRole('checkbox', { name: en.Contacts.page.selectAllOnPage }).click();
    await everybody.click();
    const ask = page.getByRole('alertdialog');
    await expect(ask).toContainText(t.notes.tags);
    await shot(page, 'deleted-tag-question');
    await page.keyboard.press('Enter'); // Starts on Cancel.
    await expect(ask).toHaveCount(0);
    await expect(everybody).toBeVisible();
    await everybody.click();
    await confirmInApp(page, 'Confirm');
    await expect(everybody).toHaveCount(0);
    await expect(page.getByRole('toolbar', { name: `${COUNT} selected` })).toBeVisible();

    // Saving the view as it is now ends the note for good.
    await menu(page).click();
    await page.getByRole('menuitem', { name: en.Contacts.detailView.saveChangesBtn }).click();
    await expect(note).toHaveCount(0);
    expect((await stored())[0].view.filters).toEqual({});
  });

  test('a phone, dark and right to left', async ({ page }) => {
    test.slow();
    await seedView('Regular customers of the shop in the old town', { listId: list }, 0);
    await seedView('Without its list', { listId: '22222222-2222-4222-8222-222222222222' }, 1);
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page);
    await noSideScroll(page);
    await menu(page).click();
    await shot(page, 'phone-menu');
    await page.getByRole('menuitemradio', { name: 'Regular customers of the shop in the old town' }).click();
    await expect(rows(page)).toHaveCount(3);
    await noSideScroll(page);
    await shot(page, 'phone-open');
    // A small laptop: the bar wraps, and the search box stays wide enough beside a long view name.
    await page.setViewportSize({ width: 1024, height: 800 });
    await expect.poll(async () => (await page.getByRole('searchbox').boundingBox())!.width).toBeGreaterThanOrEqual(120);
    await noSideScroll(page);
    await shot(page, 'laptop-open');
    await page.setViewportSize({ width: 375, height: 812 });

    await page.route('**/api/account/locale', (route) => route.fulfill({
      json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
    }));
    await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(rows(page).first()).toBeVisible();
    await menu(page).click();
    await page.getByRole('menuitemradio', { name: 'Without its list' }).click();
    await expect(page.locator('[data-view-notes]')).toBeVisible();
    await expect(rows(page).first()).toBeVisible();
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-note');
    await menu(page).click();
    await page.getByRole('menuitem').last().click();
    await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(2);
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-manage');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await menu(page).click();
    await expect(page.getByRole('menuitemradio')).toHaveCount(3);
    await shot(page, 'wide-ar-dark-menu');
  });

  test('switched off: no menu, no request for views, and the newest contacts first as before', async ({ page }) => {
    // The server sends no `contact_tools` while the switch is off (route.test.ts); the browser learns it from nowhere else.
    await page.route('**/api/account/preferences/contacts-columns', async (route) => {
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      delete body.contact_tools;
      await route.fulfill({ response, json: body });
    });
    const asked: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/api/contacts/views')) asked.push(request.url()); });
    await page.addInitScript(() => localStorage.setItem('contacts.sort.v1', '{"key":"name","dir":"desc"}'));
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    await expect(rows(page).first()).toContainText('Person 01');
    await expect(nameHead(page)).toHaveAttribute('aria-sort', 'none');
    await expect(menu(page)).toHaveCount(0);
    expect(asked).toEqual([]);
  });
});
