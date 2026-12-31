import { expect, test, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import ar from '../messages/ar.json';
import { login, settled, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// A06 (127), FLOW_FILES_ENABLED (on in scripts/e2e-server.cjs): two flows go into a file and come back as drafts, the editor shows what
// the file could not bring over, and nothing goes live before each of it is filled in or confirmed. No request leaves the machine.

let shop: Workspace;
const tags: Record<string, string> = {};

async function seedFlow(name: string, trigger: string, config: object, nodes: [string, string, object][]) {
  const id = randomUUID();
  await withDb(async (db) => {
    await db.query(`INSERT INTO flows(id,account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,$3,$4,$5,$6,'start','whatsapp')`,
      [id, shop.accountId, shop.owner.id, name, trigger, JSON.stringify(config)]);
    for (const [i, [key, type, cfg]] of nodes.entries()) {
      await db.query('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config,position_x,position_y) VALUES($1,$2,$3,$4,$5,$6,80)',
        [shop.accountId, id, key, type, JSON.stringify(cfg), i * 380]);
    }
  });
  return id;
}
const seedTag = async (name: string) => {
  tags[name] = await withDb(async (db) => (await db.query<{ id: string }>('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text AS id', [shop.accountId, shop.owner.id, name])).rows[0].id);
};
const flowNames = () => withDb(async (db) => (await db.query<{ name: string }>('SELECT name FROM flows WHERE account_id=$1 ORDER BY name', [shop.accountId])).rows.map((r) => r.name));
const statusOf = (name: string) => withDb(async (db) => (await db.query<{ status: string }>('SELECT status FROM flows WHERE account_id=$1 AND name=$2', [shop.accountId, name])).rows[0]?.status);

/** Pictures only where E2E_SHOTS names a folder, outside the project: the dev server watches the project. */
const shot = async (page: Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' });
};
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('The control cannot be reached with the Tab key');
}
async function open(page: Page, user: SeededUser, path: string) {
  page.setDefaultTimeout(60_000);
  // next dev's own badge sits on top of the page at phone width. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  await login(page, user);
  await page.goto(path);
}
const more = (page: Page) => page.getByTestId('automation-page').getByRole('button', { name: 'More', exact: true });

test.beforeAll(async () => {
  shop = await seedWorkspace('flow-files');
  await seedTag('VIP');
  await seedFlow('Welcome', 'keyword', { keywords: ['hello'], match_type: 'word' }, [
    ['start', 'start', { next_node_key: 'tag' }], ['tag', 'set_tag', { mode: 'add', tag_id: tags.VIP, next_node_key: 'team' }], ['team', 'handoff', { note: 'Please help', assign_to: shop.owner.id }]]);
  await seedFlow('Ad helper', 'ad_click', { ad_ids: ['120200000000000001'] }, [
    ['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: 'Hi from the ad', next_node_key: 'end' }], ['end', 'end', {}]]);
});
test.afterAll(async () => { await removeWorkspaces([shop.accountId], [shop.owner.id]); });

test('two flows go into a file, come back as drafts, and go live only when everything is filled in or confirmed', async ({ page }, info) => {
  test.setTimeout(240_000);
  await open(page, shop.owner, '/automation');
  const file = info.outputPath('flows.json');
  const saving = page.getByTestId('flow-file-save'), loading = page.getByTestId('flow-file-load');

  await test.step('save two flows, with the keyboard only', async () => {
    await tabTo(page, more(page));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Save as file' })).toBeVisible();
    await shot(page, 'menu');
    for (let i = 0; i < 6 && !(await page.getByRole('menuitem', { name: 'Save as file' }).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(saving).toBeVisible();
    await expect(saving.getByRole('button', { name: 'Save file' })).toHaveAttribute('aria-disabled', 'true');
    // Escape closes it, and the focus is back on the menu.
    await page.keyboard.press('Escape');
    await expect(saving).toBeHidden();
    await expect(more(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Save as file' }).press('Enter');
    for (const name of ['Welcome', 'Ad helper']) {
      await tabTo(page, saving.getByRole('checkbox', { name }));
      await page.keyboard.press('Space');
      await expect(saving.getByRole('checkbox', { name })).toBeChecked();
    }
    await expect(saving.getByRole('status')).toHaveText('2 of 50 chosen');
    await shot(page, 'save');
    await tabTo(page, saving.getByRole('button', { name: 'Save file' }));
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
    expect(download.suggestedFilename()).toMatch(/^flows-\d{4}-\d\d-\d\d\.json$/);
    await download.saveAs(file);
    await expect(page.getByText('2 flows saved to a file')).toBeVisible();
    await expect(saving).toBeHidden();
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('VIP');
    for (const secret of [tags.VIP, shop.owner.id, shop.accountId, '120200000000000001']) expect(text).not.toContain(secret);
  });

  await test.step('a refusal keeps the choice', async () => {
    await page.route('**/api/flows/export', (route) => route.fulfill({ status: 409, json: { code: 'cannot_be_saved', flow: 'Welcome', error: 'raw words' } }));
    await page.locator('[data-automation-row]').filter({ hasText: 'Welcome' }).getByRole('button', { name: /^More/ }).click();
    await page.getByRole('menuitem', { name: 'Save as file' }).click();
    await expect(saving.getByRole('checkbox', { name: 'Welcome' })).toBeChecked();
    await expect(saving.getByRole('checkbox', { name: 'Ad helper' })).not.toBeChecked();
    await saving.getByRole('button', { name: 'Save file' }).click();
    await expect(saving.getByRole('alert')).toContainText('“Welcome” can\'t be saved');
    await expect(saving).not.toContainText('raw words');
    await expect(saving.getByRole('checkbox', { name: 'Welcome' })).toBeChecked();
    await page.unroute('**/api/flows/export');
    await saving.getByRole('button', { name: 'Cancel' }).click();
  });

  // The tag of the file is gone when it is loaded; another one is there to choose.
  await withDb((db) => db.query('DELETE FROM tags WHERE id=$1', [tags.VIP]));
  await seedTag('Regular');

  await test.step('a wrong file and one that is too large are refused before they are sent', async () => {
    let sent = 0;
    page.on('request', (request) => { if (request.url().endsWith('/api/flows/import')) sent++; });
    await more(page).click();
    await page.getByRole('menuitem', { name: 'Load from file' }).click();
    const input = loading.locator('input[type=file]');
    await input.setInputFiles({ name: 'photo.json', mimeType: 'application/json', buffer: Buffer.from('{"a":1}') });
    await expect(loading.getByRole('alert')).toContainText('This is not a file of saved flows.');
    await input.setInputFiles({ name: 'big.json', mimeType: 'application/json', buffer: Buffer.alloc(1024 * 1024 + 1, 32) });
    await expect(loading.getByRole('alert')).toContainText('At most 1 MB is possible.');
    await expect(loading.getByRole('button', { name: 'Load as drafts' })).toHaveAttribute('aria-disabled', 'true');
    await shot(page, 'load-refused');
    await input.setInputFiles(file);
    await expect(loading.getByRole('alert')).toHaveCount(0);
    await expect(loading).toContainText('2 flows in this file');
    // A wrong file after the right one takes nothing away.
    await input.setInputFiles({ name: 'photo.json', mimeType: 'application/json', buffer: Buffer.from('[]') });
    await expect(loading.getByRole('alert')).toBeVisible();
    await expect(loading).toContainText('2 flows in this file');
    await input.setInputFiles(file);
    await shot(page, 'load-chosen');
    expect(sent).toBe(0);
    // The answer waits for both clicks: a second click after it would land in the finished window and take the focus.
    let clicked = () => {};
    const bothClicks = new Promise<void>((resolve) => { clicked = resolve; });
    await page.route('**/api/flows/import', async (route) => { await bothClicks; await route.continue(); });
    await loading.getByRole('button', { name: 'Load as drafts' }).dblclick();
    clicked();
    await expect(page.getByTestId('flow-file-loaded')).toHaveText('2 flows added as drafts');
    await expect(page.getByTestId('flow-file-loaded')).toBeFocused();
    expect(sent).toBe(1);
    expect(await flowNames()).toEqual(['Ad helper', 'Ad helper (2)', 'Welcome', 'Welcome (2)']);
  });

  await test.step('what is missing is listed for each draft, and the same file is not loaded twice', async () => {
    const welcome = loading.locator('[data-loaded-flow="Welcome (2)"]');
    await expect(welcome).toContainText('2 things to fill in');
    await expect(welcome).toContainText('Tag “VIP”: not found here');
    await expect(welcome).toContainText('Member: not in the file');
    await expect(loading.locator('[data-loaded-flow="Ad helper (2)"]')).toContainText('Ad: not in the file');
    await shot(page, 'loaded');
    await loading.getByRole('button', { name: 'Done' }).click();
    await expect(loading).toBeHidden();
    await expect(page.locator('[data-automation-row]').filter({ hasText: 'Welcome (2)' })).toBeVisible();
    await more(page).click();
    await page.getByRole('menuitem', { name: 'Load from file' }).click();
    await loading.locator('input[type=file]').setInputFiles(file);
    await loading.getByRole('button', { name: 'Load as drafts' }).click();
    await expect(loading.getByRole('alert')).toContainText(/This file was loaded a moment ago\..*in \d+ seconds\./);
    await expect(loading).toContainText('2 flows in this file');
    await loading.getByRole('button', { name: 'Cancel' }).click();
  });

  const note = page.getByTestId('to-fill'), bar = page.getByTestId('to-fill-bar');
  const goLive = page.getByTestId('flow-version-bar').getByRole('button', { name: 'Set live', exact: true });
  await test.step('going live is refused while something is open', async () => {
    await page.locator('[data-automation-row]').getByRole('button', { name: 'Welcome (2)', exact: true }).click();
    await expect(bar).toContainText('2 things still to fill in from the file');
    await goLive.click();
    await expect(page.getByText('Set-tag needs a tag to apply.').first()).toBeVisible();
    await expect(page.getByText('Issue 1 of 2.')).toBeVisible();
    await expect(note).toBeVisible();
    expect(await statusOf('Welcome (2)')).toBe('draft');
    await shot(page, 'editor-refused');
  });

  await test.step('the tag is chosen, the member may stay empty', async () => {
    await expect(page.locator('[data-to-fill="tag_id"]')).toContainText('The flow needs this before it can go live.');
    await expect(note.getByRole('button')).toHaveCount(0);
    await page.getByRole('combobox').filter({ hasText: 'Pick a tag' }).click();
    await page.getByRole('option', { name: 'Regular' }).click();
    await expect(page.locator('[data-to-fill="tag_id"]')).toHaveCount(0);
    await expect(bar).toContainText('1 thing still to fill in from the file');
    await bar.getByRole('button', { name: 'Show next' }).press('Enter');
    await expect(page.locator('[data-to-fill="assign_to"]')).toContainText('Left empty: the chat is not given to one member.');
    await expect(note).toBeFocused();
    await shot(page, 'editor-member');
    await tabTo(page, note.getByRole('button', { name: 'Leave it as it is: Member' }));
    await page.keyboard.press('Enter');
    await expect(bar).toHaveCount(0);
    await expect(note.getByRole('status')).toHaveText('Member: stays as it is');
    await expect(note).toBeFocused();
  });

  await test.step('now it goes live, and the choice is still there after a reload', async () => {
    await goLive.click();
    await expect.poll(() => statusOf('Welcome (2)'), { timeout: 30_000 }).toBe('active');
    // Set live loads the published flow; a reload of our own would cut that off.
    await settled(page);
    await page.reload();
    await expect(page.getByTestId('flow-version-bar')).toBeVisible();
    await expect(bar).toHaveCount(0);
  });
});

test('the windows and the note on a phone in the dark, and from right to left', async ({ page }) => {
  test.setTimeout(180_000);
  // As a loaded draft is stored, so this test does not need the one above.
  const id = await seedFlow('From a file', 'ad_click', { to_fill: { ad_ids: true } }, [['start', 'start', { next_node_key: 'end' }], ['end', 'end', {}]]);
  const all = (await flowNames()).length;
  await open(page, shop.owner, '/automation');
  await page.setViewportSize({ width: 375, height: 812 });
  await (await page.context().newCDPSession(page)).send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  await more(page).click();
  await page.getByRole('menuitem', { name: 'Save as file' }).click();
  const saving = page.getByTestId('flow-file-save');
  await saving.getByRole('button', { name: 'Select all' }).click();
  await expect(saving.getByRole('status')).toHaveText(`${all} of 50 chosen`);
  for (const button of await saving.locator('[data-slot="dialog-footer"] button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.9);
  await noSideScroll(page);
  await shot(page, 'save-phone-dark');
  await page.keyboard.press('Escape');

  await page.goto(`/whatsapp/flows/${id}`);
  const bar = page.getByTestId('to-fill-bar'), note = page.getByTestId('to-fill');
  await expect(bar).toContainText('1 thing still to fill in from the file');
  await bar.getByRole('button', { name: 'Show next' }).click();
  await expect(note).toContainText('Left empty: every ad starts the flow.');
  await noSideScroll(page);
  await shot(page, 'editor-phone-dark');

  // From right to left; the Flows texts are not in Arabic yet and show in English.
  await page.evaluate(() => localStorage.setItem('wacrm.mode', 'light'));
  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({ json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'ar'] } }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL(page.url()).origin, httpOnly: true, sameSite: 'Lax' }]);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await bar.getByRole('button').click();
  await expect(note).toBeVisible();
  await noSideScroll(page);
  await shot(page, 'editor-phone-rtl');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/automation');
  await page.getByTestId('automation-page').getByRole('button', { name: ar.UiKit.more, exact: true }).click();
  await page.getByRole('menuitem').filter({ has: page.locator('.lucide-file-up') }).click();
  await expect(page.getByTestId('flow-file-load')).toBeVisible();
  await noSideScroll(page);
  await shot(page, 'load-rtl');
});

test('a loaded flow goes live at once after its number was chosen, and a workspace without tags says where to add them', async ({ page }) => {
  test.setTimeout(180_000);
  const id = await seedFlow('Which number', 'keyword', { keywords: ['number'], match_type: 'exact' }, [['start', 'start', { next_node_key: 'end' }], ['end', 'end', {}]]);
  // As loading stores it.
  await withDb(async (db) => {
    await db.query(`UPDATE flows SET fallback_policy='{"to_fill":{"number":true}}', draft_saved_at=now() WHERE id=$1`, [id]);
    for (const n of [1, 2]) await db.query("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected')", [shop.accountId, shop.owner.id, `${randomUUID()}-${n}`]);
    await db.query('DELETE FROM tags WHERE account_id=$1', [shop.accountId]);
  });
  const tagStep = await seedFlow('No tags', 'keyword', { keywords: ['tags'], match_type: 'exact' }, [['start', 'start', { next_node_key: 'tag' }], ['tag', 'set_tag', { mode: 'add', tag_id: '', next_node_key: '' }]]);
  await open(page, shop.owner, `/whatsapp/flows/${id}`);
  const bar = page.getByTestId('to-fill-bar'), refused: number[] = [];
  page.on('response', (response) => { if (response.url().includes(`/api/flows/${id}`) && response.status() >= 400) refused.push(response.status()); });
  await expect(bar).toContainText('1 thing still to fill in from the file');
  await bar.getByRole('button', { name: 'Show next' }).click();
  await page.getByLabel('Triggers on').click();
  await page.getByRole('option').nth(1).click();
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByTestId('flow-version-bar').getByRole('button', { name: 'Set live', exact: true }).click();
  await expect.poll(() => statusOf('Which number'), { timeout: 30_000 }).toBe('active');
  expect(refused).toEqual([]);

  await settled(page);
  await page.goto(`/whatsapp/flows/${tagStep}`);
  await page.getByTestId('flow-version-bar').getByRole('button', { name: 'Set live', exact: true }).click();
  const tag = page.locator('button[id$="-tag"]');
  await expect(tag).toContainText('No tags yet. Add them in Contacts, under Tags.');
  await expect(tag).toBeDisabled();
  expect(await tag.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right + 1), 'the sentence is cut').toBe(true);
  await shot(page, 'no-tags');
});
