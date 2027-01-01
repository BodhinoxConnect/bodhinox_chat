import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import en from '../messages/en.json';

// v3.3-a (IG_COMMENT_MATCH_V2_ENABLED and IG_PUBLIC_REPLY_V2_ENABLED): the comment trigger's new settings in the flow
// builder. Instagram is off in these runs, so its answers are stubs and no request leaves the machine; only the flow
// itself is saved, in the test database.

const ACCOUNT = '00000000-0000-4000-8000-0000000000b1', POST = '17900000000000001';
const SAVED = { post_scope: 'specific', instagram_account_id: ACCOUNT, media_ids: [POST], include_keywords: ['price'], include_mode: 'word', include_typos: true,
  include_keywords_2: ['blue'], exclude_keywords: ['free'], exclude_mode: 'starts_with', public_replies: ['One', 'Two', 'Three', 'Four', 'Hi @{{username}}'] };
let shop: Workspace;

async function commentFlow(config: object): Promise<string> {
  const id = randomUUID();
  await withDb(async (db) => {
    await db.query(`INSERT INTO flows(id,account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,$3,'Comment words','ig_comment',$4,'opening','instagram')`, [id, shop.accountId, shop.owner.id, JSON.stringify(config)]);
    await db.query(`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config,position_x,position_y)
      VALUES($1,$2,'opening','ig_private_reply',$3,0,80)`, [shop.accountId, id, JSON.stringify({ text: 'Hello', opt_in_label: 'Yes', next_node_key: '' })]);
  });
  return id;
}
const stored = (id: string) => withDb(async (db) =>
  (await db.query<{ trigger_config: Record<string, unknown> }>('SELECT trigger_config FROM flows WHERE id=$1', [id])).rows[0].trigger_config);

/** Instagram as the browser sees it: one account, one post, and the two switches. */
async function stubInstagram(page: Page, on: boolean) {
  await page.route('**/api/account/channels', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    body.enabled = Array.from(new Set([...(body.enabled ?? []), 'instagram']));
    body.channels.instagram = { ...body.channels.instagram, available: true, unavailableReason: null, enabled: true, state: 'live', connection: 'live' };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/instagram/status', (route) => route.fulfill({ json: { enabled: true, appId: '1', humanAgentEnabled: false,
    ...(on ? { commentMatchV2Enabled: true, publicReplyV2Enabled: true } : {}),
    accounts: [{ id: ACCOUNT, igUserId: '17841400000000001', username: 'one_shop', name: null, status: 'active', scopes: [], missingScopes: { dm: [], comments: [] } }] } }));
  await page.route('**/api/instagram/accounts/*/media*', (route) => route.fulfill({ json: { posts: [{ id: POST, caption: 'Spring sale', isReel: false, previewUrl: null }], next: null } }));
}

/** The trigger's settings: a side panel on a computer, a bottom sheet on a phone. */
async function openTrigger(page: Page, id: string) {
  await page.goto(`/instagram/flows/${id}`);
  await page.getByTestId('when-card').getByText('price').first().click();
  const panel = page.getByTestId('trigger-panel');
  await panel.getByRole('button', { name: en.Flows.multiTrigger.edit, exact: true }).click();
  await expect(panel.locator('#trigger-include')).toBeVisible();
  return panel;
}
const isSaved = (page: Page) => expect(page.locator('[data-save-state="saved"]')).toBeVisible({ timeout: 60_000 });
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);

test.beforeAll(async () => { shop = await seedWorkspace('comment-words'); });
// next dev's own badge sits in the bottom left corner, on top of the phone sheet's first button. It is not in the product.
test.beforeEach(({ page }) => page.addInitScript(() => {
  const style = document.createElement('style');
  style.textContent = 'nextjs-portal { display: none; }';
  document.addEventListener('DOMContentLoaded', () => document.head.append(style));
}));
test.afterAll(async () => { if (shop) await removeWorkspaces([shop.accountId], [shop.owner.id]); });

test('an owner sets the new matching, takes a suggested word and adds @username with the keyboard', async ({ page }) => {
  await stubInstagram(page, true);
  let answer: { status: number; json: object } = { status: 429, json: { error: 'rate_limited' } };
  await page.route('**/api/instagram/accounts/*/keyword-suggestions', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ mediaId: POST });
    await route.fulfill(answer);
  });
  await login(page, shop.owner);
  const id = await commentFlow({ post_scope: 'specific', instagram_account_id: ACCOUNT, media_ids: [POST], include_keywords: ['price'], include_mode: 'contains',
    exclude_keywords: [], exclude_mode: 'contains', public_replies: ['Thanks!'] });
  const panel = await openTrigger(page, id);

  const word = panel.getByRole('radiogroup', { name: 'How the words match' }).first().getByRole('radio', { name: 'whole word' });
  await word.press('Enter');
  await expect(word).toBeChecked();
  const typos = panel.getByRole('checkbox', { name: 'Forgive one typing mistake' });
  await typos.press('Space');
  await expect(typos).toHaveAccessibleDescription(/5 letters or more/);
  const second = panel.getByLabel('Also needs one of these words');
  await second.fill('red');
  await second.press('Enter');

  const suggest = panel.getByRole('button', { name: 'Suggest keywords' });
  await suggest.press('Enter');
  await expect(panel.getByRole('alert').filter({ hasText: 'Too many tries' })).toBeVisible();
  answer = { status: 200, json: { words: ['price', 'cost'], comments: 120 } };
  await suggest.press('Enter');
  await expect(panel.getByRole('button', { name: 'price, added' })).toHaveAttribute('aria-disabled', 'true');
  await panel.getByRole('button', { name: 'Add cost' }).press('Enter');
  await expect(panel.getByRole('button', { name: 'cost, added' })).toBeFocused();

  const reply = panel.getByRole('textbox', { name: 'Public reply 1' });
  await reply.press('End');
  await panel.getByRole('button', { name: 'Add @username: Public reply 1' }).press('Enter');
  await expect(reply).toHaveValue('Thanks! @{{username}}');
  await expect(reply).toBeFocused();
  await expect(reply).toHaveAccessibleDescription(/Replaced by the commenter/);
  for (let i = 2; i <= 5; i++) {
    await panel.getByRole('button', { name: 'Add a reply' }).press('Enter');
    await panel.getByRole('textbox', { name: `Public reply ${i}` }).fill(`Answer ${i}`);
  }
  await expect(panel.getByRole('button', { name: 'Add a reply' })).toHaveCount(0);
  await isSaved(page);
  await expect.poll(() => stored(id)).toMatchObject({ include_mode: 'word', include_typos: true, include_keywords: ['price', 'cost'], include_keywords_2: ['red'],
    public_replies: ['Thanks! @{{username}}', 'Answer 2', 'Answer 3', 'Answer 4', 'Answer 5'] });
});

test('with the switches off nothing saved is changed or lost, and the form says what does not work', async ({ page }) => {
  await stubInstagram(page, false);
  await login(page, shop.owner);
  const id = await commentFlow(SAVED);
  const panel = await openTrigger(page, id);
  await expect(panel.getByRole('radio', { name: 'whole word' })).toBeChecked();
  await expect(panel.getByRole('radio', { name: 'begins with' })).toBeChecked();
  await expect(panel.getByText(/so this trigger starts nothing/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Suggest keywords' })).toHaveCount(0);
  await expect(panel.getByRole('textbox', { name: 'Public reply 5' })).toHaveAccessibleDescription(/This reply is skipped/);
  await expect(panel.getByText(/This reply is skipped/)).toHaveCount(1);
  // An edit elsewhere in the form saves the rest as it was.
  await panel.getByRole('textbox', { name: 'Public reply 1' }).fill('One more');
  await isSaved(page);
  await expect.poll(() => stored(id)).toEqual({ ...SAVED, public_replies: ['One more', ...SAVED.public_replies.slice(1)] });
});

test('backlog 270: a link over the maximum stays typed, and the catch-up dialog takes only the post from the line without scrolling', async ({ page }) => {
  await stubInstagram(page, true);
  await page.route('**/api/instagram/status', (route) => route.fulfill({ json: { enabled: true, appId: '1', humanAgentEnabled: false, commentSellingEnabled: true,
    accounts: [{ id: ACCOUNT, igUserId: '17841400000000001', username: 'one_shop', name: null, status: 'active', scopes: [], missingScopes: { dm: [], comments: [] } }] } }));
  const ids = Array.from({ length: 50 }, (_, i) => String(17900000000000100 + i * 2));
  const posts = ids.map((id, i) => ({ id, caption: `Post ${i + 1}`, isReel: false, previewUrl: null }));
  await page.route('**/api/instagram/accounts/*/media*', (route) => route.fulfill({ json: route.request().url().includes('link=')
    ? { post: { ...posts[0], id: '17900000000009999', caption: 'By link' } } : { posts, next: null } }));
  await login(page, shop.owner);
  const full = await commentFlow({ post_scope: 'specific', instagram_account_id: ACCOUNT, media_ids: ids, include_keywords: ['price'] });
  const panel = await openTrigger(page, full);
  const link = panel.getByLabel('Paste the link of a post or reel');
  await link.fill('https://www.instagram.com/p/DAbc_123/');
  await link.press('Enter');
  await expect(panel.getByRole('alert').filter({ hasText: 'No more than 50 posts' })).toBeVisible();
  await expect(link).toHaveValue('https://www.instagram.com/p/DAbc_123/');

  const at = '2027-01-01T00:00:00.000Z', catchups: unknown[] = [];
  // The line answers only after a post was tapped.
  let answer = () => {};
  const tapped = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/api/instagram/flows/*/next-post', async (route) => {
    await tapped;
    await route.fulfill({ json: { triggers: [{ nextAfter: at, place: null, post: { boundAt: at, permalink: null, mediaId: ids[30], instagramAccountId: ACCOUNT } }] } });
  });
  await page.route('**/api/instagram/flows/*/comment-catchup', (route) => {
    if (route.request().method() === 'POST') catchups.push(route.request().postDataJSON());
    return route.fulfill({ json: { runs: [], runId: 'r', total: 0, publicReply: false, expiresAt: at, sample: [], skipped: { window: 0, handled: 0, own: 0, notMatching: 0, overCap: 0 } } });
  });
  await page.route('**/api/account/channels', async (route) => {
    const response = await route.fetch(), body = await response.json();
    body.channels.instagram = { ...body.channels.instagram, available: true, unavailableReason: null, enabled: true, state: 'live', connection: 'live' };
    await route.fulfill({ response, json: { ...body, commentCatchup: true, enabled: Array.from(new Set([...(body.enabled ?? []), 'instagram'])) } });
  });
  for (const [scope, width] of [['next', 1280], ['any', 1280], ['any', 320]] as const) {
    const id = await commentFlow({ post_scope: scope, ...(scope === 'next' ? { next_after: at } : {}), include_keywords: ['price'] });
    await withDb((db) => db.query("UPDATE flows SET status='active' WHERE id=$1", [id]));
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`/instagram/flows/${id}`);
    await page.getByRole('button', { name: 'More actions' }).first().click();
    await page.getByRole('menuitem', { name: 'Run on recent comments' }).click();
    const dialog = page.getByRole('dialog'), tiles = dialog.getByRole('group', { name: 'Choose posts' }).getByRole('button');
    if (scope === 'next') {
      await tiles.first().click();
      await expect(tiles.first()).toHaveAttribute('aria-pressed', 'true');
      expect(await tiles.count()).toBeGreaterThan(1);
      const check = dialog.getByRole('button', { name: 'Check comments' });
      await expect(check).toBeDisabled();
      answer();
      await expect(tiles).toHaveCount(1);
      await expect(tiles.first()).toHaveAttribute('aria-pressed', 'true');
      await check.click();
      await expect.poll(() => catchups).toEqual([{ media_ids: [ids[30]], public_reply: false }]);
      continue;
    }
    // One page of posts at a time; "Load more" shows the next ones in their place.
    await expect(tiles.first()).toHaveAccessibleName('Post 1');
    const count = await tiles.count();
    expect(count).toBeLessThan(9);
    await dialog.getByRole('button', { name: 'Load more' }).click();
    await expect(tiles.first()).toHaveAccessibleName(`Post ${count + 1}`);
    await expect(tiles).toHaveCount(count);
    expect(await dialog.evaluate((d) => d.scrollHeight - d.clientHeight), `the dialog scrolls at ${width}`).toBeLessThanOrEqual(0);
    await noSideScroll(page);
    await dialog.getByRole('button', { name: 'Previous page' }).click();
    await expect(tiles.first()).toHaveAccessibleName('Post 1');
  }
});

test('the form fits a phone, dark, and from right to left', async ({ page }) => {
  await stubInstagram(page, true);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, shop.owner);
  const id = await commentFlow(SAVED);
  await page.evaluate(() => {
    localStorage.setItem('wacrm.mode', 'dark');
    localStorage.setItem('wacrm.flowEditor.view', 'canvas');
  });
  await openTrigger(page, id);
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  await noSideScroll(page);
  await page.screenshot({ path: 'test-results/comment-words-phone-dark.png', animations: 'disabled' });

  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL(page.url()).origin, httpOnly: true, sameSite: 'Lax' }]);
  const panel = await openTrigger(page, id);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  // Arabic has no flow builder texts yet, so the words stay English while the layout turns.
  await expect(panel.getByText(en.Flows.triggers.igComment.excludeKeywords)).toBeVisible();
  await noSideScroll(page);
  await page.screenshot({ path: 'test-results/comment-words-phone-arabic.png', animations: 'disabled' });
});
