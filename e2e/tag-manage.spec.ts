import { expect, test, type Locator, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { login, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// A07 (150): an admin renames, colours, describes, changes and deletes tags after seeing where they are used; a member sees the tags
// of colleagues. The switch is set in scripts/e2e-server.cjs.
const t = en.Settings.tagsAndFields;
const m = t.manage;
let shop: Workspace;
let home: Workspace;
let agent: SeededUser;
const ids: Record<string, string> = {};

/** Pictures only where E2E_SHOTS names a folder, outside the project: the dev server watches the project. */
const shot = async (page: Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' });
};
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
/** Goes to a control with the Tab key alone, as a keyboard user does. */
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('The control cannot be reached with the Tab key');
}
const row = (page: Page, name: string) => page.locator('[data-tag-row]').filter({ has: page.getByText(name, { exact: true }) });
const tick = (page: Page, name: string) => page.getByRole('checkbox', { name: `Select ${name}`, exact: true });
const stored = () => withDb(async (db) => (await db.query<Record<string, string | null>>(
  'SELECT name, color, category, emoji, description FROM tags WHERE account_id=$1 ORDER BY name', [shop.accountId])).rows);
async function open(page: Page, user: SeededUser, path = '/contacts/tags') {
  // next dev's own badge sits on top of the page at phone width. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  await login(page, user);
  await page.goto(path);
}

test.describe('managing tags', () => {
  test.use({ actionTimeout: 60_000 });
  test.beforeEach(async () => {
    test.slow();
    shop = await seedWorkspace('tag-manage');
    home = await seedWorkspace('tag-agent');
    agent = home.owner;
    await withDb(async (db) => {
      await db.query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',now()-interval '1 day')", [shop.accountId, agent.id]);
      await db.query(`INSERT INTO contacts(account_id,user_id,name,phone) SELECT $1,$2,'Person '||n,'9198700'||lpad(n::text,5,'0') FROM generate_series(1,3) n`, [shop.accountId, shop.owner.id]);
      for (const [name, by, category] of [['VIP', shop.owner.id, null], ['Newsletter', agent.id, null], ['Old stock', shop.owner.id, null], ['Wholesale', shop.owner.id, 'Buyers']] as const)
        ids[name] = (await db.query<{ id: string }>("INSERT INTO tags(account_id,user_id,name,color,category) VALUES($1,$2,$3,'#10b981',$4) RETURNING id", [shop.accountId, by, name, category])).rows[0].id;
      await db.query("INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT $1,id,$2 FROM contacts WHERE account_id=$1", [shop.accountId, ids.VIP]);
      await db.query('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4)', [shop.accountId, shop.owner.id, 'Loyal buyers',
        JSON.stringify({ version: 1, conditions: [{ type: 'tags', op: 'any_of', tag_ids: [ids.VIP] }] })]);
    });
  });
  test.afterEach(() => removeWorkspaces([shop.accountId, home.accountId], [shop.owner.id, agent.id]));

  test('with the keyboard only: a colleague\'s tag is there; rename, colour, emoji and description; the emoji shows on the contact', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, shop.owner);
    await expect(row(page, 'Newsletter')).toBeVisible({ timeout: 90_000 });
    await expect(row(page, 'VIP')).toContainText('3 people');

    await tabTo(page, row(page, 'VIP').getByRole('button', { name: 'VIP', exact: true }));
    await page.keyboard.press('Enter');
    const window = page.getByRole('dialog', { name: t.editTag });
    const name = window.getByLabel(t.tagNameLabel);
    await expect(name).toBeFocused();
    await expect(name).toHaveAccessibleDescription(m.renameHint);
    // A name that a colleague's tag has, in capitals.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('NEWSLETTER');
    await page.keyboard.press('Enter');
    await expect(window.getByRole('alert')).toHaveText(m.nameTaken);
    await expect(name).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Loyal');
    const emoji = window.getByRole('textbox', { name: 'Emoji' });
    await tabTo(page, emoji);
    await page.keyboard.insertText('AB');
    await page.keyboard.press('Enter');
    await expect(emoji).toHaveAccessibleDescription(m.emojiInvalid);
    await expect(emoji).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('👑');
    await tabTo(page, window.getByRole('button', { name: 'Use Blue' }));
    await page.keyboard.press('Enter');
    await tabTo(page, window.getByLabel('Description'));
    await page.keyboard.type('Bought three times or more');
    await shot(page, 'edit');
    await tabTo(page, window.getByRole('button', { name: t.save, exact: true }));
    await page.keyboard.press('Enter');
    await expect(window).toBeHidden();
    // The emoji is hidden from screen readers: the button is called by the name alone.
    await expect(row(page, 'Loyal').getByRole('button', { name: 'Loyal', exact: true })).toBeVisible();
    await expect(row(page, 'Loyal')).toContainText('👑');
    await expect(row(page, 'Loyal')).toContainText('Bought three times or more');
    expect((await stored())[0]).toEqual({ name: 'Loyal', color: '#3b82f6', category: null, emoji: '👑', description: 'Bought three times or more' });
    await shot(page, 'list');

    // A new tag takes both in one window.
    await page.getByRole('button', { name: t.addTag }).click();
    const add = page.getByRole('dialog', { name: t.addTag });
    await add.getByLabel(t.tagNameLabel).fill('Birthday');
    await add.getByRole('button', { name: 'Emoji' }).click();
    await page.getByRole('button', { name: '🎉' }).click();
    await add.getByLabel('Description').fill('Send a card');
    await shot(page, 'add');
    await add.getByRole('button', { name: t.addTag }).click();
    await expect(add).toBeHidden();
    await expect(row(page, 'Birthday')).toContainText('🎉');
    expect((await stored())[0]).toMatchObject({ name: 'Birthday', emoji: '🎉', description: 'Send a card' });

    // Only the second step fails: the tag is there, and its window opens with what is missing.
    await page.route('**/api/tags/*', (route) => route.fulfill({ status: 500, json: { error: 'x' } }), { times: 1 });
    await page.getByRole('button', { name: t.addTag }).click();
    await add.getByLabel(t.tagNameLabel).fill('Second try');
    await add.getByRole('textbox', { name: 'Emoji' }).fill('🔥');
    await add.getByRole('button', { name: t.addTag }).click();
    await expect(page.getByText(m.extrasNotSaved)).toBeVisible();
    await expect(window.getByLabel(t.tagNameLabel)).toHaveValue('Second try');
    await expect(window.getByRole('textbox', { name: 'Emoji' })).toHaveValue('🔥');
    await window.getByRole('button', { name: t.save, exact: true }).click();
    await expect(row(page, 'Second try')).toContainText('🔥');

    await page.goto('/contacts');
    const chip = page.locator('[data-contact-row]').first().locator('[title="Bought three times or more"]');
    await expect(chip).toContainText('👑Loyal', { timeout: 90_000 });
    await shot(page, 'table');
    const contact = await withDb(async (db) => (await db.query<{ id: string }>("SELECT id FROM contacts WHERE account_id=$1 AND name='Person 1'", [shop.accountId])).rows[0].id);
    await page.goto(`/contacts/${contact}`);
    await expect(page.locator('[title="Bought three times or more"]')).toContainText('👑Loyal', { timeout: 90_000 });
    await shot(page, 'profile');

    const chat = await withDb(async (db) => (await db.query<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at)
      VALUES($1,$2,$3,'open','Hello',now()) RETURNING id`, [shop.accountId, shop.owner.id, contact])).rows[0].id);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`/inbox?c=${chat}`);
    // A narrow window opens the panel on request, a wide one shows it from the start.
    const who = page.locator('.studio-thread-header [data-thread-who]');
    await expect(who).toBeVisible({ timeout: 90_000 });
    if (await who.getAttribute('aria-expanded') !== 'true') await who.click();
    const section = page.locator('[data-panel-section="tags"]');
    await section.locator('summary').click({ timeout: 90_000, position: { x: 20, y: 12 } });
    await expect(section.locator('[title="Bought three times or more"]')).toContainText('👑Loyal');
    await shot(page, 'chat-panel');
  });

  test('many at once: change the colour and category, then delete after seeing the uses; one that failed is named and tried again', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, shop.owner);
    await tabTo(page, tick(page, 'Newsletter'));
    await page.keyboard.press('Space');
    await tabTo(page, tick(page, 'Old stock'));
    await page.keyboard.press('Space');
    const bar = page.getByRole('toolbar', { name: m.barLabel });
    await expect(bar).toContainText('2 selected');
    await shot(page, 'selected');
    await bar.getByRole('button', { name: m.change }).focus();
    await page.keyboard.press('Enter');
    const window = page.getByRole('dialog');
    await expect(window).toHaveAccessibleName('Change 2 tags');
    const save = window.getByRole('button', { name: t.save, exact: true });
    await expect(save).toBeDisabled();
    await tabTo(page, window.getByRole('button', { name: 'Use Red' }));
    await page.keyboard.press('Enter');
    await tabTo(page, window.getByRole('checkbox', { name: m.changeCategory }));
    await page.keyboard.press('Space');
    await expect(window.getByLabel(t.categoryLabel, { exact: true })).toBeFocused();
    await page.keyboard.type('Marketing');
    await shot(page, 'change');
    await page.keyboard.press('Enter');
    await expect(window).toBeHidden();
    await expect(page.getByText('2 tags updated')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Marketing' })).toBeVisible();
    await expect(bar).toHaveCount(0);
    expect((await stored()).filter((one) => one.category === 'Marketing').map((one) => [one.name, one.color])).toEqual([['Newsletter', '#ef4444'], ['Old stock', '#ef4444']]);

    await page.getByRole('checkbox', { name: 'Select all', exact: true }).click();
    await expect(bar).toContainText('4 selected');
    await tick(page, 'Wholesale').click();
    await bar.getByRole('button', { name: 'Delete selected' }).focus();
    await page.keyboard.press('Enter');
    await expect(window).toHaveAccessibleName('Delete 3 tags?');
    await expect(window.locator('[data-tag-use]')).toHaveCount(3);
    const vip = window.locator('[data-tag-use]').filter({ hasText: 'VIP' });
    await expect(vip).toContainText('3 contacts');
    await expect(vip).toContainText('Segment: Loyal buyers');
    await expect(window.getByText(m.usedNote)).toBeVisible();
    // Starts on Cancel: a stray Enter deletes nothing.
    await expect(window.getByRole('button', { name: t.cancel, exact: true })).toBeFocused();
    await shot(page, 'delete-uses');

    // The server deletes two, and says that the third failed.
    let posts = 0;
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    await page.route('**/api/tags/bulk', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posts += 1;
      if (posts > 1) return route.continue();
      await held;
      const body = route.request().postDataJSON() as { ids: string[]; action: object };
      const response = await route.fetch({ postData: JSON.stringify({ ...body, ids: body.ids.filter((id) => id !== ids.VIP) }) });
      const answer = await response.json() as { done: number; failed: object[] };
      await route.fulfill({ response, json: { ...answer, failed: [{ id: ids.VIP, name: 'VIP', code: 'failed' }] } });
    });
    const go = window.getByRole('button', { name: 'Delete 3 tags', exact: true });
    await tabTo(page, go);
    await page.keyboard.press('Enter');
    await expect(window.getByText(m.working)).toBeVisible();
    await shot(page, 'working');
    // No second request, and the window stays.
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await expect(window).toBeVisible();
    release();
    await expect(window.locator('[data-tag-failed]')).toContainText('1 tag was not deleted');
    await expect(window.locator('[data-tag-failed]')).toContainText('VIP');
    expect(posts).toBe(1);
    await expect(page.getByText('2 tags deleted')).toBeVisible();
    expect((await stored()).map((one) => one.name)).toEqual(['VIP', 'Wholesale']);
    await shot(page, 'failed');
    const again = window.getByRole('button', { name: 'Try again' });
    await expect(again).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(window).toBeHidden();
    await expect(page.locator('[data-tag-row]')).toHaveCount(1);
    expect((await stored()).map((one) => one.name)).toEqual(['Wholesale']);
    // The delete button is gone; the keyboard is still at the list.
    expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  });

  test('an agent sees every tag and no button that changes one; the settings page counts them all', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withDb((db) => db.query("UPDATE tags SET emoji='🏷️', description='Asked for our news' WHERE id=$1", [ids.Newsletter]));
    await open(page, agent);
    await expect(page.locator('[data-tag-row]')).toHaveCount(4, { timeout: 90_000 });
    await expect(row(page, 'Newsletter')).toContainText('Asked for our news');
    const main = page.locator('[data-contact-page]');
    await expect(main.getByRole('button')).toHaveCount(0);
    await expect(main.getByRole('checkbox')).toHaveCount(0);
    await expect(page.getByRole('button', { name: t.addTag })).toHaveCount(0);
    await shot(page, 'agent');
    await page.goto('/settings?tab=overview');
    await expect(page.getByText(/^4 tags ·/)).toBeVisible({ timeout: 90_000 });
  });

  test('switched off: colleagues\' tags, no emoji, no tick boxes, only the category in the window', async ({ page }) => {
    // The server sends no `contact_tools` while the switch is off (route.test.ts); the browser learns it from nowhere else.
    await page.route('**/api/account/preferences/contacts-columns', async (route) => {
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      delete body.contact_tools;
      await route.fulfill({ response, json: body });
    });
    const asked: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/api/tags')) asked.push(request.url()); });
    await withDb((db) => db.query("UPDATE tags SET emoji='👑', description='Hidden' WHERE id=$1", [ids.VIP]));
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, shop.owner);
    await expect(row(page, 'Newsletter')).toBeVisible({ timeout: 90_000 });
    const main = page.locator('[data-contact-page]');
    await expect(main).not.toContainText('👑');
    await expect(main).not.toContainText('Hidden');
    await expect(main.getByRole('checkbox')).toHaveCount(0);
    await shot(page, 'off');
    await row(page, 'Newsletter').getByRole('button', { name: 'Newsletter', exact: true }).click();
    const window = page.getByRole('dialog');
    await expect(window.getByRole('combobox').or(window.getByRole('textbox'))).toHaveCount(1);
    await window.getByLabel(t.categoryLabel).fill('News');
    await window.getByRole('button', { name: t.save, exact: true }).click();
    await expect(page.getByRole('heading', { name: 'News', exact: true })).toBeVisible();
    expect(asked).toEqual([]);
  });

  test('a phone, dark and right to left', async ({ page }) => {
    await withDb((db) => db.query("UPDATE tags SET name='Customers who asked for the wholesale price list', emoji='📦', description='They get the price list on the first Monday of every month, together with the new stock.' WHERE id=$1", [ids.Wholesale]));
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, shop.owner);
    await expect(page.locator('[data-tag-row]')).toHaveCount(4, { timeout: 90_000 });
    await tick(page, 'VIP').click();
    await noSideScroll(page);
    await shot(page, 'phone');

    await page.route('**/api/account/locale', (route) => route.fulfill({
      json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
    }));
    await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const rows = page.locator('[data-tag-row]');
    await expect(rows).toHaveCount(4);
    for (const box of [0, 1]) await rows.nth(box).getByRole('checkbox').click();
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark');
    await page.getByRole('toolbar').getByRole('button').nth(1).click();
    await expect(page.getByRole('dialog').locator('[data-tag-use]')).toHaveCount(2);
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-delete');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await rows.first().getByRole('button').first().click();
    await expect(page.getByRole('dialog').getByRole('textbox')).not.toHaveCount(0);
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-edit');
  });
});
