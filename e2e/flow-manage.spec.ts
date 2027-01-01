import { expect, test, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import sharp from 'sharp';
import { encodeQr, qrSvgMarkup } from '../src/lib/qr/encode';
import { login, settled, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp } from './ui';

// A06, first pull request (FLOW_MANAGE_TOOLS_ENABLED, FLOW_STEP_OPTIONS_ENABLED and INSTAGRAM_REF_EXTRAS_ENABLED, on in
// scripts/e2e-server.cjs): the order of flows with the keyboard only, the switch for keyword replies, favourites, the search by
// a post link, 12 paths, the contact's own time zone, and QR codes of ref links. Instagram is off in these runs, so its
// answers are stubs and no request leaves the machine.

const IG_ONE = '00000000-0000-4000-8000-0000000000a1', IG_TWO = '00000000-0000-4000-8000-0000000000a2';
let shop: Workspace, other: Workspace;
const ids: Record<string, string> = {};

/** A flow with these steps, live unless `draft`; later calls make younger flows. */
async function flow(name: string, type: string, config: object, o: { scope?: string; draft?: boolean; nodes?: [string, string, object][] } = {}) {
  const nodes = o.nodes ?? [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: name, next_node_key: '' }]] as [string, string, object][];
  const scope = o.scope ?? 'whatsapp', id = randomUUID();
  await withDb(async (db) => {
    await db.query(`INSERT INTO flows(id,account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope,created_at)
      VALUES($1,$2,$3,$4,$5,$6,'start',$7,now()-interval '1 day'+make_interval(secs=>$8))`,
    [id, shop.accountId, shop.owner.id, name, type, JSON.stringify(config), scope, Object.keys(ids).length]);
    for (const [i, [key, node, cfg]] of nodes.entries()) {
      await db.query('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config,position_x,position_y) VALUES($1,$2,$3,$4,$5,$6,80)',
        [shop.accountId, id, key, node, JSON.stringify(cfg), i * 380]);
    }
    if (o.draft) return;
    const version = await db.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,$3,$4,'start','{}',$5,$6,$7) RETURNING id`, [shop.accountId, id, type, JSON.stringify(config), scope,
      JSON.stringify(nodes.map(([node_key, node_type, cfg]) => ({ node_key, node_type, config: cfg }))), shop.owner.id]);
    await db.query("UPDATE flows SET status='active',published_version_id=$2 WHERE id=$1", [id, version.rows[0].id]);
  });
  ids[name] = id;
}
const storedOrder = () => withDb(async (db) =>
  ((await db.query<{ o: string[] }>('SELECT flow_order::text[] AS o FROM automation_settings WHERE account_id=$1', [shop.accountId])).rows[0]?.o ?? [])
    .map((id) => Object.keys(ids).find((name) => ids[name] === id)));

const account = (id: string, username: string) => ({ id, igUserId: '17841400000000001', username, name: null, status: 'active',
  scopes: ['instagram_basic'], missingScopes: { dm: [], comments: [] }, accessExpiresAt: null, lastWebhookAt: null, lastErrorCode: null, unsupportedEventCount: 0,
  unsupportedEventLastAt: null, connectedAt: '2026-12-05T08:00:00.000Z', disconnectedAt: null, connectionKind: 'unified', facebookPageId: null });

/** Instagram on, with these accounts, as the browser sees it. */
async function stubInstagram(page: Page, accounts: ReturnType<typeof account>[]) {
  await page.route('**/api/account/channels', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    body.enabled = Array.from(new Set([...(body.enabled ?? []), 'instagram']));
    body.channels.instagram = { ...body.channels.instagram, available: true, unavailableReason: null, enabled: true, state: 'live', connection: 'live' };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/instagram/status', (route) => route.fulfill({ json: { enabled: true, appId: '1', humanAgentEnabled: false, unifiedAvailable: true,
    unifiedPageAvailable: true, instagramLoginAvailable: false, accounts } }));
}

/** Pictures only where E2E_SHOTS names a folder, outside the project: the dev server watches the project. */
const shot = async (page: Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' });
};
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
/** At least 44 by 44 pixels to touch: the control itself, or what lies over its edge for the finger. */
async function bigEnough(target: Locator) {
  const size = await target.evaluate((el) => {
    // offsetWidth, not getBoundingClientRect: a window that is still growing open counts at its full size.
    const box = { width: (el as HTMLElement).offsetWidth, height: (el as HTMLElement).offsetHeight }, after = getComputedStyle(el, '::after');
    const over = after.position === 'absolute' && after.content !== 'none' ? [parseFloat(after.width), parseFloat(after.height)] : [0, 0];
    return [Math.max(box.width, over[0]), Math.max(box.height, over[1])];
  });
  expect(Math.min(...size), await target.getAttribute('aria-label') ?? '').toBeGreaterThanOrEqual(43.9);
}
/** Goes to a control with the Tab key alone, as a keyboard user does. */
async function tabTo(page: Page, target: Locator, key = 'Tab') {
  await expect(target).toBeVisible();
  for (let i = 0; i < 60; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  throw new Error('The control cannot be reached with the Tab key');
}
async function open(page: Page, user: SeededUser, path: string) {
  // next dev's own badge sits on top of the page at phone width. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  await login(page, user);
  await page.goto(path);
}
async function dark(page: Page) {
  await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
}
/** A phone's width and a finger instead of a mouse: buttons are then at least 44 pixels high (src/app/studio.css). */
async function onPhone(page: Page) {
  await page.setViewportSize({ width: 375, height: 812 });
  await (await page.context().newCDPSession(page)).send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await expect.poll(() => page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
}
/** The dark squares of a QR code in a PNG, without its white edge of 4 squares. */
async function squares(png: Buffer, size: number): Promise<boolean[][]> {
  const { data, info } = await sharp(png).flatten({ background: '#fff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const side = info.width / (size + 8);
  const dark = (x: number, y: number) => data[(Math.floor((y + 4.5) * side) * info.width + Math.floor((x + 4.5) * side)) * info.channels] < 128;
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => dark(x, y)));
}
const row = (page: Page, name: string) => page.locator(`[data-automation-row="flow:${ids[name]}"]`);
const orderOf = (group: Locator) => group.getByRole('listitem').evaluateAll((items) => items.map((item) => item.querySelector('.flex-1')?.textContent));

test.beforeAll(async () => {
  shop = await seedWorkspace('flow-manage');
  other = await seedWorkspace('flow-member');
  const word = { keywords: ['price'], match_type: 'contains' };
  await flow('Alpha', 'keyword', word);
  await flow('Bravo', 'keyword', word);
  await flow('Charlie', 'keyword', word);
  await flow('Goodbye', 'default_reply', {});
  await flow('Comment one post', 'ig_comment', { post_scope: 'specific', media_ids: ['17900000000000001'] }, { scope: 'instagram' });
  await flow('Comment next post', 'ig_comment', { post_scope: 'next', next_after: '2026-12-01T00:00:00Z' }, { scope: 'instagram' });
  await flow('Comment every post', 'ig_comment', { post_scope: 'any' }, { scope: 'instagram' });
  const paths = [...'ABCDEF'].map((id, i) => ({ id, weight: i === 0 ? 50 : 10, next_node_key: '' }));
  await flow('Options', 'keyword', { keywords: ['options'] }, { draft: true, nodes: [
    ['start', 'start', { next_node_key: 'split' }], ['split', 'randomizer', { paths, sticky: true }],
    ['wait', 'smart_delay', { mode: 'duration', amount: 1, unit: 'hours', send_window: { from: '09:00', to: '18:00', weekdays: [1, 2, 3, 4, 5] }, next_node_key: '' }]] });
});
test.afterAll(async () => { if (other) await removeWorkspaces([shop.accountId, other.accountId], [shop.owner.id, other.owner.id]); });

test('an admin orders the flows with only the keyboard; a second admin\'s change is not lost', async ({ page }) => {
  await open(page, shop.owner, '/automation');
  const openButton = page.getByTestId('flow-order-open');
  await tabTo(page, openButton);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Which flow answers first' });
  const keywords = dialog.getByRole('region', { name: 'Keyword' });
  await expect.poll(() => orderOf(keywords)).toEqual(['Alpha', 'Bravo', 'Charlie']);
  // One flow of its kind: nothing to order.
  await expect(dialog.getByRole('region', { name: 'Default reply' }).getByRole('button')).toHaveCount(0);

  await test.step('up twice, and once more at the top', async () => {
    const up = dialog.getByRole('button', { name: 'Move Charlie up' });
    await bigEnough(up);
    await tabTo(page, up);
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('status')).toHaveText('Charlie is now number 2 of 3');
    await expect(up).toBeFocused();
    await page.keyboard.press('Space');
    await expect(dialog.getByRole('status')).toHaveText('Charlie is now number 1 of 3');
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('status')).toHaveText('Charlie is already first');
    await expect(up).toBeFocused();
    expect(await orderOf(keywords)).toEqual(['Charlie', 'Alpha', 'Bravo']);
    await shot(page, 'order-desktop');
  });

  await test.step('Escape asks before the new order is lost', async () => {
    await page.keyboard.press('Escape');
    const ask = page.getByRole('alertdialog');
    await expect(ask).toContainText('Discard the new order?');
    await page.keyboard.press('Escape');
    await expect(ask).toBeHidden();
    expect(await orderOf(keywords)).toEqual(['Charlie', 'Alpha', 'Bravo']);
  });

  await test.step('saved, and the focus goes back to where it was', async () => {
    await tabTo(page, dialog.getByRole('button', { name: 'Save order' }));
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Order saved. It counts from the next message.')).toBeVisible();
    await expect(openButton).toBeFocused();
    expect(await storedOrder()).toEqual(['Charlie']);
  });

  await test.step('somebody else saves first: the new list shows, and nothing is overwritten', async () => {
    await page.keyboard.press('Enter');
    await expect.poll(() => orderOf(keywords)).toEqual(['Charlie', 'Alpha', 'Bravo']);
    await tabTo(page, dialog.getByRole('button', { name: 'Move Alpha up' }));
    await page.keyboard.press('Enter');
    await withDb((db) => db.query('UPDATE automation_settings SET flow_order=$2::uuid[] WHERE account_id=$1', [shop.accountId, [ids.Bravo]]));
    const save = dialog.getByRole('button', { name: 'Save order' });
    await tabTo(page, save);
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('alert')).toHaveText(/The order was changed meanwhile/);
    await expect.poll(() => orderOf(keywords)).toEqual(['Bravo', 'Alpha', 'Charlie']);
    await expect(save).toBeFocused();
    await shot(page, 'order-changed');
    expect(await storedOrder()).toEqual(['Bravo']);
    // Nothing of one's own is left, so Escape closes at once.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  await test.step('while it is saved nothing closes the window or moves a flow, and a lost connection keeps the change', async () => {
    let go = () => {};
    const gate = new Promise<void>((resolve) => { go = resolve; });
    await page.route('**/api/flows/settings', async (route) => { await gate; await route.abort(); });
    await openButton.click();
    await dialog.getByRole('button', { name: 'Move Charlie up' }).click();
    await dialog.getByRole('button', { name: 'Save order' }).click();
    await expect(dialog.getByRole('button', { name: 'Move Alpha up' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(dialog).toBeVisible();
    go();
    await expect(dialog.getByRole('alert')).toContainText("Couldn't save.");
    expect(await orderOf(keywords)).toEqual(['Bravo', 'Charlie', 'Alpha']);
    await page.unroute('**/api/flows/settings');
    await page.keyboard.press('Escape');
    await confirmInApp(page, 'Discard');
    await expect(dialog).toBeHidden();
  });

  await test.step('a channel without a live flow is named, not swapped for another', async () => {
    await page.goto('/automation/keywords');
    const atClash = page.getByRole('button', { name: 'Which flow answers first: price' }).first();
    await expect(atClash).toBeVisible();
    // Its last live flow stops before the window opens.
    await page.route('**/api/flows/settings?flows=1', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, live_flows: body.live_flows.filter((f: { channel: string }) => f.channel === 'instagram') } });
    });
    await atClash.click();
    await expect(dialog.getByRole('button', { name: 'WhatsApp' })).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog).toContainText('No live flows here yet.');
    await page.unroute('**/api/flows/settings?flows=1');
    await page.goto('/automation');
    await expect(openButton).toBeVisible();
  });

  await test.step('on a phone, in the dark, from the menu', async () => {
    await onPhone(page);
    await dark(page);
    await expect(openButton).toBeHidden();
    await page.getByTestId('automation-page').getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Answer order' }).click();
    await expect(keywords).toBeVisible();
    for (const button of await dialog.locator('ol button, [data-slot="dialog-footer"] button').all()) await bigEnough(button);
    await noSideScroll(page);
    await shot(page, 'order-phone-dark');
    // Dragging has a mouse's twin in the buttons, so touch is enough.
    await dialog.getByRole('button', { name: 'Move Charlie up' }).click();
    expect(await orderOf(keywords)).toEqual(['Bravo', 'Charlie', 'Alpha']);
  });
});

test('dragging a flow onto another puts it there', async ({ page }) => {
  await withDb((db) => db.query('DELETE FROM automation_settings WHERE account_id=$1', [shop.accountId]));
  await open(page, shop.owner, '/automation/keywords');
  // From a clash, on the kind of start it is about.
  await page.getByRole('button', { name: 'Which flow answers first: price' }).first().click();
  const keywords = page.getByRole('dialog').getByRole('region', { name: 'Keyword' });
  await keywords.getByRole('listitem').filter({ hasText: 'Charlie' }).dragTo(keywords.getByRole('listitem').filter({ hasText: 'Alpha' }));
  await expect.poll(() => orderOf(keywords)).toEqual(['Charlie', 'Alpha', 'Bravo']);
  await page.getByRole('dialog').getByRole('button', { name: 'Save order' }).click();
  await expect.poll(storedOrder).toEqual(['Charlie']);
});

test('an admin stops all keyword replies, every Automation page says so, and starts them again', async ({ page }) => {
  await open(page, shop.owner, '/automation/keywords');
  const card = page.getByTestId('keyword-replies');
  const toggle = card.getByRole('switch', { name: 'Keyword replies in chats' });
  await expect(toggle).toBeChecked();
  await tabTo(page, toggle);
  await page.keyboard.press('Space');
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('Stop all keyword replies?');
  await expect(ask).toContainText('stop words');
  await shot(page, 'keywords-confirm');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await confirmInApp(page, 'Stop keyword replies');
  await expect(toggle).not.toBeChecked();
  await expect(card.getByTestId('keyword-replies-changed')).toHaveText(/^Turned off by E2E flow-manage on /);
  await shot(page, 'keywords-off');

  for (const path of ['/automation', '/automation/basic', '/automation/rules', '/automation/sequences']) {
    await page.goto(path);
    await expect(page.getByTestId('keyword-replies-off')).toContainText('Keyword replies in chats are off.');
  }
  await onPhone(page);
  await page.goto('/automation');
  const bar = page.getByTestId('keyword-replies-off');
  await bigEnough(bar.getByRole('button', { name: 'Turn on again' }));
  await noSideScroll(page);
  await shot(page, 'off-bar-phone');
  await page.goto('/automation/keywords');
  await expect(toggle).toBeVisible();
  await noSideScroll(page);
  await shot(page, 'keywords-off-phone');
  await page.goto('/automation');
  await bar.getByRole('button', { name: 'Turn on again' }).press('Enter');
  await expect(bar).toBeHidden();
  // The button is gone, the keyboard's place is not: it goes on at the search box.
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.closest('[data-testid="automation-page"]') !== null)).toBe(true);
  const stored = await withDb(async (db) => (await db.query('SELECT keyword_replies_off FROM automation_settings WHERE account_id=$1', [shop.accountId])).rows);
  expect(stored).toEqual([{ keyword_replies_off: false }]);
});

test('a star keeps a flow in Favourites, for this member', async ({ page }) => {
  await open(page, shop.owner, '/automation');
  const star = (name: string) => page.getByRole('button', { name: `Favourite: ${name}`, exact: true });
  /** Changes a star and waits until it is saved: a reload right after the click would cut the request off. */
  const saved = async (act: () => Promise<void>) => {
    const answer = page.waitForResponse((response) => response.url().endsWith('/api/flows/favourites'));
    await act();
    expect((await answer).status()).toBe(200);
  };
  await star('Bravo').focus();
  await bigEnough(star('Bravo'));
  await saved(() => page.keyboard.press('Space'));
  await expect(star('Bravo')).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(star('Bravo')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-rail-entry="favourites"]').click();
  await expect(row(page, 'Bravo')).toBeVisible();
  await expect(row(page, 'Alpha')).toHaveCount(0);
  await shot(page, 'favourites');
  // Taken off by mistake: the flow stays until the view is left, so the star can be put back.
  await saved(() => star('Bravo').click());
  await expect(star('Bravo')).toHaveAttribute('aria-pressed', 'false');
  await expect(row(page, 'Bravo')).toBeVisible();
  await saved(() => star('Bravo').click());
  // A refusal says why, and the star is as before.
  await page.locator('[data-rail-entry="all"]').click();
  await page.route('**/api/flows/favourites', (route) => route.fulfill({ status: 409, json: { error: 'favourites_limit', code: 'favourites_limit' } }));
  // With a mouse the star of a flow without one shows only on its row.
  await row(page, 'Alpha').hover();
  await star('Alpha').click();
  await expect(page.getByText('You can have up to 100 favourites.')).toBeVisible();
  await expect(star('Alpha')).toHaveAttribute('aria-pressed', 'false');

  // A phone has no rail: the Filters panel has it.
  await onPhone(page);
  await page.getByTestId('filters-button').click();
  await page.getByTestId('filters-panel').getByRole('button', { name: 'Favourites' }).click();
  await page.keyboard.press('Escape');
  await expect(row(page, 'Alpha')).toHaveCount(0);
  await expect(page.getByTestId('active-filters')).toContainText('Favourites');
  await noSideScroll(page);
  await shot(page, 'favourites-phone');
});

test('the search box takes an Instagram post link', async ({ page }) => {
  await stubInstagram(page, [account(IG_ONE, 'one_shop'), account(IG_TWO, 'two_shop')]);
  const asked: string[] = [];
  let answer: object = { post: { id: '17900000000000001' }, flows: [{ id: ids['Comment every post'], fit: 'every' }, { id: ids['Comment next post'], fit: 'chosen' }] };
  let second = { status: 429, json: { error: 'x' } as object };
  await page.route('**/api/instagram/accounts/*/media?link=*', (route) => {
    const url = new URL(route.request().url());
    const two = url.pathname.includes(IG_TWO);
    asked.push(`${two ? 'two' : 'one'} ${url.searchParams.get('link')}`);
    return route.fulfill(two ? second : { json: answer });
  });
  await open(page, shop.owner, '/automation');
  // Whatever is picked beside it: the link is searched in every flow.
  await page.locator('[data-rail-entry="trash"]').click();
  await expect(page.getByTestId('trash-note')).toBeVisible();
  const search = page.getByPlaceholder('Search automations');
  const note = page.getByTestId('post-search');
  const rows = page.locator('[data-automation-row]');
  const link = 'https://www.instagram.com/p/DAbc_123/?igsh=1';
  await search.fill(link);
  await expect(page.getByRole('heading', { name: 'Flows for this post' })).toBeVisible();
  await expect(page.getByTestId('trash-note')).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Comment next post');
  await expect(page.getByRole('heading', { name: 'Runs on every post' })).toBeVisible();
  await expect(note.getByRole('status')).toContainText('2 flows found');
  expect([...asked].sort()).toEqual([`one ${link}`, `two ${link}`]);

  await test.step('an account over the limit, then with a fault: only that one is asked again', async () => {
    await expect(note).toContainText('Too many searches in a short time');
    second = { status: 409, json: { error: 'instagram_token_invalid' } };
    await note.getByRole('button', { name: 'Retry' }).press('Enter');
    await expect(note).toContainText("Couldn't search @two_shop.");
    await shot(page, 'post-link');
    second = { status: 200, json: { post: null, flows: [] } };
    await note.getByRole('button', { name: 'Retry' }).press('Enter');
    await expect(note.getByRole('button')).toHaveCount(0);
    await expect(note).toBeFocused();
    await expect(rows).toHaveCount(2);
    expect(asked.slice(2)).toEqual([`two ${link}`, `two ${link}`]);
  });

  answer = { post: { id: '17900000000000009' }, flows: [] };
  await search.fill('instagram.com/reel/DAyy_888');
  await expect(note).toContainText('No live or stopped flow is set for this post');
  answer = { post: null, flows: [] };
  await search.fill('instagram.com/reel/DAzz_999');
  await expect(note).toContainText('This post is not among the newest 400 posts');
  await expect(rows).toHaveCount(0);
  // Any other address is a search by name, and the filters count again.
  const before = asked.length;
  await search.fill('https://evil.example/p/DAbc_123/');
  await expect(note).toHaveCount(0);
  await expect(page.getByTestId('trash-note')).toBeVisible();
  await page.locator('[data-rail-entry="all"]').click();
  await expect(page.getByText('You can also paste the link of an Instagram post.')).toBeVisible();
  expect(asked).toHaveLength(before);
});

test('accounts that cannot be read are not taken for "none connected"', async ({ page }) => {
  await stubInstagram(page, [account(IG_ONE, 'one_shop')]);
  let down = true;
  await page.route('**/api/instagram/status', (route) => (down ? route.fulfill({ status: 500, json: {} }) : route.fallback()));
  await page.route('**/api/instagram/accounts/*/media?link=*', (route) => route.fulfill({ json: { post: null, flows: [] } }));
  await open(page, shop.owner, '/automation');
  await page.getByPlaceholder('Search automations').fill('instagram.com/p/DAbc_123');
  const note = page.getByTestId('post-search');
  await expect(note).toContainText("Couldn't load your Instagram accounts");
  await expect(note).not.toContainText('Connect an Instagram account first');
  down = false;
  await note.getByRole('button', { name: 'Retry' }).click();
  await expect(note).toContainText('This post is not among the newest 400 posts');
});

test('the Keywords page: a clash of a draft gets no order button, and a failed read says so', async ({ page }) => {
  const order = page.getByRole('button', { name: 'Which flow answers first: price' });
  await open(page, shop.owner, '/automation/keywords');
  await expect(order).toHaveCount(3);
  await expect(page.getByText('Same word in 2 others')).toHaveCount(3);
  // Charlie's draft moves on; "price" is still what is live, and the table shows the draft.
  await withDb((db) => db.query(`UPDATE flows SET trigger_config='{"keywords":["price","cost"],"match_type":"contains"}' WHERE id=$1`, [ids.Charlie]));
  try {
    await page.reload();
    await expect(page.getByText('cost', { exact: true })).toBeVisible();
    await expect(order).toHaveCount(2);
  } finally {
    await withDb((db) => db.query('UPDATE flows f SET trigger_config=v.trigger_config FROM flow_versions v WHERE v.id=f.published_version_id AND f.id=$1', [ids.Charlie]));
  }
  await page.route('**/api/flows/settings*', (route) => route.fulfill({ status: 500, json: {} }));
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: "Couldn't load the switch for keyword replies." })).toBeVisible();
  await expect(page.getByTestId('keyword-replies')).toHaveCount(0);
  await page.unroute('**/api/flows/settings*');
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('keyword-replies')).toBeVisible();
  await expect(page.getByText("Couldn't load the switch for keyword replies.")).toHaveCount(0);
});

test('a plain member sees that keyword replies are off and has stars, but no switch and no order', async ({ page }) => {
  await withDb(async (db) => {
    // The oldest membership is the one a login opens.
    await db.query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',now()-interval '1 day') ON CONFLICT DO NOTHING", [shop.accountId, other.owner.id]);
    await db.query(`INSERT INTO automation_settings(account_id,keyword_replies_off,keyword_replies_changed_at,keyword_replies_changed_by) VALUES($1,true,now(),$2)
      ON CONFLICT(account_id) DO UPDATE SET keyword_replies_off=true,keyword_replies_changed_at=now(),keyword_replies_changed_by=$2`, [shop.accountId, shop.owner.id]);
  });
  await open(page, other.owner, '/automation');
  const bar = page.getByTestId('keyword-replies-off');
  await expect(bar).toContainText('Turned off by E2E flow-manage on ');
  await expect(bar.getByRole('button')).toHaveCount(0);
  await expect(page.getByTestId('flow-order-open')).toHaveCount(0);
  await expect(page.locator('[data-rail-entry="favourites"]')).toBeVisible();
  await bar.getByRole('link', { name: 'Open Keywords' }).click();
  const card = page.getByTestId('keyword-replies');
  await expect(card).toContainText('Off');
  await expect(page.getByText(/^Same word in/).first()).toBeVisible();
  await expect(card.getByRole('switch')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Which flow answers first/ })).toHaveCount(0);
  await shot(page, 'member-keywords');
});

test('with the switch off the pages are as they were', async ({ page }) => {
  await page.route('**/api/flows/settings*', (route) => route.fulfill({ status: 404, json: { error: 'not_available', code: 'not_available' } }));
  await open(page, shop.owner, '/automation');
  await expect(row(page, 'Alpha')).toBeVisible();
  await expect(page.getByTestId('flow-order-open')).toHaveCount(0);
  await expect(page.locator('[data-rail-entry="favourites"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Favourite: / })).toHaveCount(0);
  await shot(page, 'switch-off');
  await page.goto('/automation/keywords');
  await expect(page.getByTestId('keywords-page')).toBeVisible();
  await expect(page.getByText(/^Also starts/).first()).toBeVisible();
  await expect(page.getByTestId('keyword-replies')).toHaveCount(0);
  await expect(page.getByText("Couldn't load the switch")).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Which flow answers first/ })).toHaveCount(0);
});

test('12 paths on the canvas, and the contact\'s own time zone, stay after a reload', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, shop.owner, `/whatsapp/flows/${ids.Options}`);
  const node = (key: string) => page.locator(`.react-flow__node[data-id="${key}"]`);
  const panel = page.getByTestId('step-panel');
  await node('split').click();
  const add = panel.getByRole('button', { name: 'Add variation' });
  for (let i = 0; i < 6; i++) await add.click();
  await expect(add).toBeDisabled();
  await expect(panel.getByText('Assigned: 100%')).toBeVisible();
  await expect(panel.getByText(/Changing the paths or their shares moves some contacts/)).toBeVisible();
  // The slider, the number and the bin of each path say which path they are for.
  await expect(panel.getByLabel(/^Path L/)).toHaveCount(3);
  // A bin goes with its path; the keyboard's place moves to the next one.
  await panel.getByRole('button', { name: /^Path K/ }).press('Enter');
  await expect(panel.getByLabel(/^Path K/)).toHaveCount(0);
  await expect(panel.getByRole('slider', { name: /^Path L/ })).toBeFocused();
  await add.click();
  // Each path has its own port to draw a line from.
  await expect(node('split').locator('.react-flow__handle.source')).toHaveCount(12);
  await shot(page, 'paths-canvas');
  await page.keyboard.press('Escape');
  await node('wait').click();
  const tick = panel.getByRole('checkbox', { name: "Use the contact's own time zone" });
  await expect(panel.locator('#contact-zone-wait-help')).toBeVisible();
  await tick.focus();
  await page.keyboard.press('Space');
  await expect(tick).toBeChecked();
  await expect(tick).toHaveAccessibleDescription(/country/);
  await shot(page, 'time-zone');
  await expect(page.locator('[data-save-state="saved"]')).toBeVisible({ timeout: 60_000 });
  await page.reload();
  await node('split').click();
  await expect(panel.getByRole('spinbutton')).toHaveCount(12);

  await test.step('on a phone, in the dark', async () => {
    await onPhone(page);
    await dark(page);
    await settled(page);
    await page.getByTestId('editor-more').click();
    await page.getByRole('menuitemradio', { name: 'Simple builder' }).click();
    const steps = page.getByTestId('basic-builder').getByRole('navigation', { name: 'Steps' });
    await steps.getByRole('button', { name: /^Randomizer/ }).first().click();
    const editor = page.getByTestId('step-editor');
    await expect(editor.getByRole('spinbutton')).toHaveCount(12);
    const bin = editor.getByRole('button', { name: /^Path L/ });
    await bigEnough(bin);
    expect(await bin.evaluate((el) => el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right), 'the bin sticks out of its box').toBe(true);
    await noSideScroll(page);
    await editor.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await shot(page, 'paths-phone-dark');
    await steps.getByRole('button', { name: /^Smart delay/ }).first().click();
    await expect(editor.getByRole('checkbox', { name: "Use the contact's own time zone" })).toBeChecked();
    await noSideScroll(page);
    await bigEnough(editor.locator('label', { hasText: "Use the contact's own time zone" }));
    await editor.locator('#contact-zone-wait-help').scrollIntoViewIfNeeded();
    await shot(page, 'time-zone-phone-dark');
  });
});

test('a ref link gets extra data and a QR code to download', async ({ page }) => {
  await stubInstagram(page, [account(IG_ONE, 'one_shop')]);
  await page.route('**/api/instagram/ref-links', (route) => route.fulfill({ json: { extras: true, links: [{ flowId: ids['Comment one post'], flowName: 'Summer sale', flowStatus: 'active',
    key: 'summer', instagramAccountId: IG_ONE, username: 'one_shop', url: 'https://ig.me/m/one_shop?ref=summer' }] } }));
  await open(page, shop.owner, '/instagram/ref-links');
  const data = page.locator('#ref-link-data');
  await data.fill('partner 42');
  await expect(page.getByText('https://ig.me/m/one_shop?ref=summer=partner-42')).toBeVisible();
  const download = async (kind: 'PNG' | 'SVG') => {
    const waiting = page.waitForEvent('download');
    await page.getByRole('button', { name: `QR code (${kind}): summer-partner-42` }).press('Enter');
    const file = await waiting;
    return { name: file.suggestedFilename(), bytes: fs.readFileSync(await file.path()) };
  };
  const png = await download('PNG'), svg = await download('SVG');
  expect([png.name, svg.name]).toEqual(['instagram-qr-summer-partner-42.png', 'instagram-qr-summer-partner-42.svg']);
  // The codes hold the link with its data, square by square (encodeQr has its own tests against the standard).
  const code = encodeQr('https://ig.me/m/one_shop?ref=summer=partner-42');
  expect(svg.bytes.toString()).toBe(qrSvgMarkup(code));
  expect(await squares(png.bytes, code.length)).toEqual(code);
  await shot(page, 'ref-links');
  await data.fill('a=b');
  await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toBeVisible();
  await expect(data).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('button', { name: 'QR code (PNG): summer' })).toBeDisabled();
  await shot(page, 'ref-links-bad');
  // Too long is refused, not cut to a label that is valid and wrong.
  await data.fill('x'.repeat(80));
  await expect(page.getByRole('alert').filter({ hasText: 'at most 64' })).toBeVisible();
  await data.fill('');
  await onPhone(page);
  await dark(page);
  const small = page.getByRole('button', { name: 'QR code (SVG): summer' });
  await bigEnough(small);
  await noSideScroll(page);
  await shot(page, 'ref-links-phone-dark');
});
