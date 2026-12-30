import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import type { CrmProposalDto } from '../src/lib/ai/crm-proposal-decisions';
import { fixtures, login, settled, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// v3.4-e: the CRM fields the AI may propose, and its suggestions in a chat. No CRM is connected in these tests, so the CRM routes and the
// decisions are answered here; the server's side is tested in src/lib/ai/crm-proposals.integration.test.ts. The first test asks the real route.
const t = en.Crm.proposals, a = en.Crm.aiFields, call = en.Contacts.aiSuggestions;
const [contact, chat] = [randomUUID(), randomUUID()];
let shop: Workspace;

test.beforeAll(async () => {
  shop = await seedWorkspace('ai-crm-updates');
  const { accountId, owner } = shop;
  await withDb(async (db) => {
    await db.query("INSERT INTO contacts(id,account_id,user_id,phone,name) VALUES($1,$2,$3,'919800000571','Asha Verma')", [contact, accountId, owner.id]);
    await db.query(`INSERT INTO conversations(id,account_id,user_id,contact_id,status,last_message_text,last_message_at)
      VALUES($1,$2,$3,$4,'open','we are 40 people now',now())`, [chat, accountId, owner.id, contact]);
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'customer','text','we are 40 people now','delivered')",
      [accountId, chat]);
  });
});
test.afterAll(async () => { if (shop) await removeWorkspaces([shop.accountId], [shop.owner.id]); });

const noSideways = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
const item = (id: string, over: Partial<CrmProposalDto> = {}): CrmProposalDto => ({
  id, provider: 'hubspot', field: 'Team size', type: 'text', current: '12', value: '40', reason: 'we are 40 people now', message_id: null, status: 'waiting', code: null,
  auto: false, record_proven: true, is_undo: false, can_decide: true, undo: null, decided_by: null, created_at: '2027-04-22T10:00:00Z', applied_at: null, ...over });

/** Answers the decisions from `items`. An accepted one is written after two more looks at the list. */
async function proposals(page: Page, items: CrmProposalDto[] | null) {
  const state = { items, sent: [] as { id: string; body: unknown }[], refuse: null as string | null, looks: 0 };
  await page.route('**/api/account/channels', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), crm: true } });
  });
  // The details come after the suggestions: the focus must not be lost then.
  await page.route(/\/api\/contacts\/[^/]+\/crm$/, async (route) => { await new Promise((done) => setTimeout(done, 1500)); await route.fulfill({ json: { records: [{
    provider: 'hubspot', connection: 'active', linked: true, name: 'Asha Verma', owner: 'Ravi', stage: 'Lead', company: 'Verma Traders', last_activity: null, extra: [],
    url: 'https://app.hubspot.com/contacts/1/record/0-1/2', error: null, synced_at: new Date().toISOString(), tried_at: null, stale: false, push: null, has_phone: true, can_act: true }] } }); });
  await page.route(/\/api\/ai\/crm-proposals/, async (route) => {
    const id = /crm-proposals\/([^/?]+)$/.exec(route.request().url())?.[1];
    if (!state.items) return route.fulfill({ status: 404, json: { code: 'not_found' } });
    if (!id) {
      if (state.items.some((x) => x.status === 'queued') && ++state.looks > 1) {
        state.looks = 0;
        state.items = state.items.map((x) => (x.status === 'queued' ? { ...x, status: 'applied', applied_at: '2027-04-22T10:05:00Z', undo: x.is_undo ? null : 'available' } : x));
      }
      return route.fulfill({ json: { proposals: state.items } });
    }
    const body = route.request().postDataJSON() as { action: string };
    state.sent.push({ id, body });
    if (state.refuse) {
      const code = state.refuse;
      state.refuse = null;
      state.items = state.items.filter((x) => x.id !== id);
      return route.fulfill({ status: 409, json: { error: code, code } });
    }
    const one = state.items.find((x) => x.id === id)!;
    if (body.action === 'dismiss') state.items = state.items.filter((x) => x.id !== id);
    else if (body.action === 'accept') Object.assign(one, { status: 'queued', can_decide: false });
    else {
      one.undo = null;
      state.items = [item('back', { field: one.field, current: one.value, value: one.current, reason: null, status: 'queued', can_decide: false, is_undo: true }), ...state.items];
    }
    return route.fulfill({ json: { status: body.action === 'dismiss' ? 'dismissed' : 'queued' } });
  });
  return state;
}
const banner = (page: Page) => page.locator('[data-crm-proposal-banner]');
const list = (page: Page) => page.getByTestId('crm-proposals');
const row = (page: Page, field: string) => list(page).getByRole('listitem').filter({ hasText: field });
async function openChat(page: Page) {
  await page.goto(`/whatsapp/inbox?c=${chat}`);
  await expect(page.locator('[data-thread-banners]')).toBeAttached();
}

test('the real route answers, and a chat without a suggestion is as before', async ({ page }) => {
  test.slow(); // the first page of the run is compiled here
  await login(page, shop.owner);
  const read = (id: string) => page.evaluate(async (c) => {
    const res = await fetch(`/api/ai/crm-proposals?conversation=${c}`);
    return { status: res.status, body: await res.json() };
  }, id);
  expect(await read(chat)).toEqual({ status: 200, body: { proposals: [] } });
  expect((await read(randomUUID())).status).toBe(404);
  await openChat(page);
  await settled(page);
  await expect(banner(page)).toHaveCount(0);
  await expect(page.getByText(t.title)).toHaveCount(0);
});

test('on a phone: found above the messages, accepted, put back, and another one dismissed, by keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, shop.owner);
  const state = await proposals(page, [item('p1'), item('p2', { field: 'Favourite plan', current: null, value: 'a-very-long-value-without-a-single-space-'.repeat(4) })]);
  await openChat(page);
  await expect(banner(page)).toContainText('The AI suggests 2 changes in your CRM');
  await settled(page);
  await noSideways(page);
  await banner(page).getByRole('button', { name: t.review }).press('Enter');
  await expect(list(page)).toBeFocused();
  await expect(list(page)).toBeInViewport();
  await expect(page.getByText('Verma Traders')).toBeVisible();
  await expect(list(page)).toBeFocused();
  await expect(row(page, 'Team size')).toContainText('we are 40 people now');
  await expect(row(page, 'Favourite plan').getByText(call.empty, { exact: true })).toBeVisible();
  await noSideways(page);

  await list(page).getByRole('button', { name: 'Accept: Team size' }).press('Enter');
  await expect(row(page, 'Team size')).toContainText('Sending to HubSpot');
  await expect(row(page, 'Team size')).toBeFocused();
  // The list is loaded again by itself until it is written.
  await expect(row(page, 'Team size')).toContainText('Updated in HubSpot');
  await list(page).getByRole('button', { name: 'Dismiss: Favourite plan' }).press('Enter');
  await expect(list(page).getByRole('status')).toHaveText(t.dismissed);
  await expect(row(page, 'Favourite plan')).toHaveCount(0);

  await list(page).getByRole('button', { name: `${t.undo}: Team size` }).press('Enter');
  const back = row(page, t.undoNote);
  await expect(back).toContainText('Updated in HubSpot');
  await expect(back.locator('dd')).toHaveText(['40', '12']);
  await expect(list(page).getByRole('button')).toHaveCount(0);
  expect(state.sent).toEqual([{ id: 'p1', body: { action: 'accept' } }, { id: 'p2', body: { action: 'dismiss' } }, { id: 'p1', body: { action: 'undo' } }]);
});

test('not proven, unclear, not updated, and someone who was faster', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, shop.owner);
  const over = { can_decide: false, reason: null };
  const state = await proposals(page, [item('p1', { record_proven: false }), item('p2', { ...over, field: 'City', status: 'unknown', code: 'outcome_unknown' }),
    item('p3', { ...over, field: 'Plan', status: 'failed', code: 'validation_rule' }), item('p4', { ...over, field: 'Start', status: 'changed_meanwhile' }),
    item('p5', { ...over, field: 'Tier', current: null, status: 'applied', undo: 'manual', applied_at: '2027-04-22T10:05:00Z' })]);
  await openChat(page);
  await banner(page).getByRole('button', { name: t.review }).click();
  await expect(row(page, 'Team size')).toContainText(t.unproven);
  await expect(list(page).getByRole('button', { name: 'Accept: Team size' })).toHaveAccessibleDescription(t.unproven);
  await expect(row(page, 'City')).toContainText(t.unclear);
  await expect(row(page, 'City').getByRole('link', { name: t.openReview })).toHaveAttribute('href', '/settings?tab=needs-review');
  await expect(row(page, 'City').getByRole('button')).toHaveCount(0);
  await expect(row(page, 'Plan')).toContainText('Not updated: A validation rule in the CRM refused it');
  await expect(row(page, 'Start')).toContainText('The value changed in HubSpot meanwhile. Nothing was written.');
  await expect(row(page, 'Tier')).toContainText('Clear it in HubSpot.');
  await expect(row(page, 'Tier').getByRole('link', { name: 'Open in HubSpot' })).toHaveAttribute('href', 'https://app.hubspot.com/contacts/1/record/0-1/2');

  state.refuse = 'decided';
  await list(page).getByRole('button', { name: 'Accept: Team size' }).click();
  await expect(list(page).getByRole('status')).toHaveText(t.errors.decided);
  await expect(row(page, 'Team size')).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);
});

test('a decision that ends after a switch to another chat of the customer leaves that chat alone; Review goes to the CRM where something waits', async ({ page }) => {
  const second = randomUUID();
  await withDb(async (db) => {
    await db.query(`WITH number AS (INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($2,$3,$5,'unused','connected') RETURNING id)
      INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id,status,last_message_text,last_message_at)
      SELECT $1::uuid,$2,$3,$4::uuid,id,'open','the second chat',now() - interval '1 hour' FROM number`, [second, shop.accountId, shop.owner.id, contact, `e2e-${second}`]);
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'customer','text','the second chat','delivered')", [shop.accountId, second]);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, shop.owner);
  await proposals(page, []);
  let release = () => {}, asked = 0;
  await page.route(/\/api\/ai\/crm-proposals/, async (route) => {
    if (route.request().method() === 'POST') {
      if (asked++) await new Promise<void>((done) => { release = done; });
      return route.fulfill({ status: 409, json: { error: 'open', code: 'open' } });
    }
    const other = route.request().url().includes(second);
    return route.fulfill({ json: { proposals: other ? [item('s1', { field: 'City' }), item('s2', { provider: 'zoho', field: 'Plan', status: 'applied', can_decide: false })] : [item('p1')] } });
  });
  await openChat(page);
  const accept = page.getByRole('button', { name: 'Accept: Team size' });
  await accept.click();
  await expect(page.getByText(t.errors.open)).toBeVisible();
  await expect(accept).not.toHaveAttribute('aria-disabled', 'true');
  await accept.click();
  await expect.poll(() => asked).toBe(2);
  await page.getByText('the second chat').first().click();
  await expect(row(page, 'City')).toBeVisible();
  // What was said in the first chat is not said here.
  await expect(page.getByText(t.errors.open)).toHaveCount(0);
  const answered = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().includes('/crm-proposals/'));
  release();
  await answered;
  await expect(page.getByRole('button', { name: 'Accept: City' })).not.toHaveAttribute('aria-disabled', 'true');
  await expect(banner(page)).toBeVisible();
  await expect(row(page, 'Team size')).toHaveCount(0);
  // The other CRM, with nothing to decide, is open too.
  await page.locator('[data-panel-section="crm"] summary').filter({ hasText: 'Zoho' }).click();
  await expect(row(page, 'Plan')).toBeVisible();
  await banner(page).getByRole('button', { name: t.review }).click();
  await expect(list(page).filter({ hasText: 'City' })).toBeFocused();
});

test('with the switch off the chat says nothing about it', async ({ page }) => {
  await login(page, shop.owner);
  await proposals(page, null);
  const answered = page.waitForResponse(/\/api\/ai\/crm-proposals/);
  await openChat(page);
  await answered;
  await settled(page);
  await expect(banner(page)).toHaveCount(0);
  await expect(page.getByText(t.title)).toHaveCount(0);
});

/** The CRM routes of the settings, answered from `saved`; each save is kept. */
async function settings(page: Page, user: SeededUser, saved: { name: string; label: string; when: string; auto: boolean }[] | undefined) {
  await login(page, user);
  const field = (name: string, label: string, type = 'text', refused: string | null = null) => ({ name, label, type, objects: ['contact'], auto_allowed: !refused, auto_refused: refused });
  const offered = [field('notes', 'Favourite drink', 'choice'), field('hint', 'Delivery hint', 'text', 'text'), field('size', 'Team size', 'number', 'number'), field('step', 'Next step', 'choice', 'stage')];
  const state = { saved, saves: [] as unknown[] };
  await page.route(/\/api\/integrations\/crm(\/hubspot(\/fields)?)?(\?.*)?$/, async (route) => {
    const url = route.request().url();
    if (url.includes('/fields')) return route.fulfill({ json: { fields: offered } });
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { ai_write_fields: { name: string; when: string; auto: boolean }[] };
      state.saves.push(body);
      state.saved = body.ai_write_fields.map((entry) => ({ ...entry, label: offered.find((f) => f.name === entry.name)!.label }));
      return route.fulfill({ json: {} });
    }
    return route.fulfill({ json: { providers: [{ provider: 'hubspot', available: true, connection: { status: 'active', connected_at: '2027-04-01T00:00:00Z', settings: {
      external_label: '4242', push_new_contacts: true, field_map: [], display_fields: [], chat_link_field: null, chat_link_ready: true, last_error_code: null, last_synced_at: null,
      ...(state.saved ? { ai_write_fields: state.saved.map((entry) => ({ ...entry, type: 'choice', objects: ['contact'] })) } : {}) } } }] } });
  });
  await page.goto('/settings?tab=integrations&app=crm');
  return { state, open: page.getByRole('button', { name: new RegExp(a.title) }), sheet: page.getByRole('dialog', { name: a.title }) };
}

test('the owner chooses the fields, on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { state, open, sheet } = await settings(page, shop.owner, []);
  await open.click();
  await sheet.getByRole('checkbox', { name: 'Favourite drink', exact: true }).press('Space');
  await sheet.getByRole('checkbox', { name: 'Team size', exact: true }).click();
  const drink = sheet.getByRole('group', { name: 'Favourite drink' }), size = sheet.getByRole('group', { name: 'Team size' });
  await drink.getByRole('textbox').fill('names\ta drink');
  await drink.getByRole('checkbox', { name: `Favourite drink: ${a.auto}` }).click();
  await expect(size.getByRole('checkbox')).toBeDisabled();
  await expect(size).toContainText(a.refused.number);
  const hint = sheet.getByRole('checkbox', { name: 'Delivery hint', exact: true });
  await hint.click();
  await expect(sheet.getByRole('group', { name: 'Delivery hint' })).toContainText(a.refused.text);
  await hint.click();
  await expect(sheet.getByText('2 of 10 fields')).toBeVisible();
  await settled(page);
  await noSideways(page);
  await sheet.getByRole('button', { name: en.Crm.display.save }).click();
  await expect(sheet).toBeHidden();
  expect(state.saves).toEqual([{ ai_write_fields: [{ name: 'notes', when: 'names a drink', auto: true }, { name: 'size', when: '', auto: false }] }]);
  await expect(page.getByText('2 of 10 fields')).toBeVisible();
});

test('an admin cannot change what the owner allowed without asking, and sees nothing while the switch is off', async ({ page }) => {
  const { state, open, sheet } = await settings(page, fixtures().users.admin, [{ name: 'notes', label: 'Favourite drink', when: 'names a drink', auto: true }]);
  await open.click();
  const drink = sheet.getByRole('group', { name: 'Favourite drink' });
  await expect(drink.getByRole('checkbox')).toBeDisabled();
  await expect(drink.getByRole('checkbox')).toBeChecked();
  await expect(drink.getByRole('textbox')).toBeDisabled();
  await expect(drink).toContainText(a.ownerOnly);
  state.saved = undefined;
  await page.reload();
  await expect(page.getByRole('button', { name: new RegExp(en.Crm.display.row) })).toBeVisible();
  await expect(page.getByText(a.title)).toHaveCount(0);
});
