import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import en from '../messages/en.json';

// v3.3-b (IG_DEFAULT_REPLY_V2_ENABLED and IG_FOLLOW_GATE_V2_ENABLED): the default reply's settings, "Ask to follow" in the
// step and in quick automations. Instagram is off in these runs, so its answers are stubs and no request leaves the
// machine; only the flow itself is saved, in the test database.

const reply = en.Flows.triggers.defaultReply, follow = en.Flows.nodes.igProfile, quick = en.Instagram.quickAutomations;
const SAVED = { frequency: 'once_per_24h', every_days: 14, skip_story_replies: true };
const GATE = { rules: [{ subject: 'ig_profile', subject_key: 'follows_business', operator: 'equals', value: 'true' }], true_next: '', false_next: '' };
let shop: Workspace;

async function replyFlow(trigger: object, step: object = GATE): Promise<string> {
  const id = randomUUID();
  await withDb(async (db) => {
    await db.query(`INSERT INTO flows(id,account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,$3,'Default answer','default_reply',$4,'follows','instagram')`, [id, shop.accountId, shop.owner.id, JSON.stringify(trigger)]);
    await db.query(`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config,position_x,position_y)
      VALUES($1,$2,'follows','condition',$3,0,80)`, [shop.accountId, id, JSON.stringify(step)]);
  });
  return id;
}
const stored = (id: string) => withDb(async (db) =>
  (await db.query<{ trigger_config: Record<string, unknown> }>('SELECT trigger_config FROM flows WHERE id=$1', [id])).rows[0].trigger_config);

/** Instagram as the browser sees it: one account and the two switches. */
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
    ...(on ? { defaultReplyV2Enabled: true, followGateV2Enabled: true } : {}),
    accounts: [{ id: '00000000-0000-4000-8000-0000000000b1', igUserId: '17841400000000001', username: 'one_shop', name: null, status: 'active', scopes: [], missingScopes: { dm: [], comments: [] } }] } }));
  await page.route('**/api/instagram/accounts/*/media*', (route) => route.fulfill({ json: { posts: [], next: null } }));
}

/** The trigger's settings: a side panel on a computer, a bottom sheet on a phone. */
async function openTrigger(page: Page, id: string) {
  await page.goto(`/instagram/flows/${id}`);
  await page.getByTestId('when-card').getByText(en.Flows.builder.triggerDefaultReplyTitle).first().click();
  const panel = page.getByTestId('trigger-panel');
  await panel.getByRole('button', { name: en.Flows.multiTrigger.edit, exact: true }).click();
  await expect(panel.locator('#trigger-frequency')).toBeVisible();
  return panel;
}
const isSaved = (page: Page) => expect(page.locator('[data-save-state="saved"]')).toBeVisible({ timeout: 20_000 });
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);

// next dev's own badge sits in the bottom left corner, on top of the phone sheet's first button. It is not in the product.
test.beforeEach(({ page }) => page.addInitScript(() => {
  const style = document.createElement('style');
  style.textContent = 'nextjs-portal { display: none; }';
  document.addEventListener('DOMContentLoaded', () => document.head.append(style));
}));
test.beforeAll(async () => { shop = await seedWorkspace('default-reply'); });
test.afterAll(async () => { if (shop) await removeWorkspaces([shop.accountId], [shop.owner.id]); });

test('an owner sets the days and leaves story replies out with the keyboard', async ({ page }) => {
  await stubInstagram(page, true);
  await login(page, shop.owner);
  const id = await replyFlow({ frequency: 'every_time' });
  const panel = await openTrigger(page, id);
  // The default reply has the longest name of all triggers: its box stays inside the panel.
  const [box, frame] = [(await panel.locator('#canvas-trigger-type').boundingBox())!, (await panel.boundingBox())!];
  expect(box.x + box.width).toBeLessThan(frame.x + frame.width);
  await panel.locator('#trigger-frequency').press('Enter');
  await page.getByRole('option', { name: reply.everyDays }).press('Enter');
  const days = panel.getByRole('spinbutton', { name: reply.days });
  await expect(days).toHaveValue('7');
  await days.fill('');
  await expect(days).toHaveAccessibleDescription(/whole number of days from 1 to 90/);
  await days.fill('30');
  const story = panel.getByRole('checkbox', { name: reply.skipStory });
  await story.press('Space');
  await expect(story).toBeChecked();
  await isSaved(page);
  await expect.poll(() => stored(id)).toEqual({ frequency: 'once_per_24h', every_days: 30, skip_story_replies: true });
});

test('with the switches off nothing saved is changed or lost, and the form says what happens instead', async ({ page }) => {
  await stubInstagram(page, false);
  await login(page, shop.owner);
  const id = await replyFlow(SAVED);
  const panel = await openTrigger(page, id);
  await expect(panel.getByRole('spinbutton', { name: reply.days })).toHaveValue('14');
  await expect(panel.getByText(reply.everyDaysOff)).toBeVisible();
  await expect(panel.getByText(reply.skipStoryOff)).toBeVisible();
  await panel.getByRole('spinbutton', { name: reply.days }).fill('20');
  await isSaved(page);
  await expect.poll(() => stored(id)).toEqual({ ...SAVED, every_days: 20 });
});

test('quick automations send both follow choices, and an emptied number of tries is not sent', async ({ page }) => {
  await stubInstagram(page, true);
  let sent: Record<string, unknown> | null = null;
  await page.route('**/api/instagram/wizards', async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 400, json: { error: 'Stopped by the test', field: 'body' } });
  });
  await login(page, shop.owner);
  await page.goto('/automation?wizard=grow_followers');
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('checkbox', { name: follow.remember }).press('Space');
  await expect(sheet.getByText(quick.followGateNote)).toHaveCount(0);
  await sheet.getByRole('checkbox', { name: follow.sendAnyway }).press('Space');
  const tries = sheet.getByRole('spinbutton', { name: follow.tries });
  await expect(tries).toHaveValue('2');
  await sheet.getByLabel(quick.reward, { exact: true }).fill('https://example.com/gift');
  await tries.fill('');
  await sheet.getByRole('button', { name: quick.finish }).click();
  await expect(tries).toBeFocused();
  expect(sent).toBeNull();
  await tries.fill('3');
  await sheet.getByRole('button', { name: quick.finish }).click();
  await expect.poll(() => sent).toMatchObject({ wizard: 'grow_followers', follow_remember: true, follow_max_tries: 3 });
});

test('the form fits a phone, dark, and from right to left', async ({ page }) => {
  await stubInstagram(page, true);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, shop.owner);
  const id = await replyFlow(SAVED, { ...GATE, follow_remember: true, follow_max_tries: 2 });
  await page.evaluate(() => {
    localStorage.setItem('wacrm.mode', 'dark');
    localStorage.setItem('wacrm.flowEditor.view', 'canvas');
  });
  await openTrigger(page, id);
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  await noSideScroll(page);
  await page.getByRole('checkbox', { name: reply.skipStory }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/default-reply-phone-dark.png', animations: 'disabled' });

  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL(page.url()).origin, httpOnly: true, sameSite: 'Lax' }]);
  const panel = await openTrigger(page, id);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(panel.getByText(reply.skipStory)).toBeVisible();
  await noSideScroll(page);
  await panel.getByText(reply.skipStory).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/default-reply-phone-arabic.png', animations: 'disabled' });

  // The two choices of "Ask to follow" in the step.
  await panel.getByRole('button', { name: en.Flows.builder.studioClose, exact: true }).click();
  await page.locator('.react-flow__node').filter({ hasText: 'First step' }).click();
  await expect(page.getByRole('checkbox', { name: follow.remember })).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: follow.tries })).toHaveValue('2');
  await page.getByRole('spinbutton', { name: follow.tries }).scrollIntoViewIfNeeded();
  await noSideScroll(page);
  await page.screenshot({ path: 'test-results/default-reply-phone-step.png', animations: 'disabled' });
});
