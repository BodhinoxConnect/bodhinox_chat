import { randomBytes, randomUUID } from 'node:crypto';
import { argon2id, hash } from 'argon2';
import { expect, test, type Page } from '@playwright/test';
import { login, settled, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp, mirrored, pickOption } from './ui';

// ca3-d1 the calling rules (VOICE_LINES_ENABLED and an invented text of the terms come from scripts/e2e-server.cjs): the owner accepts the terms, an
// admin keeps the do-not-call list and the complaints, and both start from the page of a call. No phone company is contacted.

const run = randomBytes(4).toString('hex');
/** 14 and not 91: no real numbers. Unique over all runs. */
const digits = String(Date.now()).slice(-7);
const callerPhone = `1424${digits}`, agentsPhone = `1425${digits}`, blocked = `1426${digits}`;
let workspace: Workspace;
let admin: SeededUser, agent: SeededUser;
let adminsCall = '', agentsCall = '';

const sql = (text: string, values: unknown[]) => withDb((db) => db.query(text, values));

async function seedMember(role: 'admin' | 'agent'): Promise<SeededUser> {
  const user: SeededUser = { id: randomUUID(), email: `e2e-${run}-rules-${role}@example.invalid`, password: `Aa1!${randomBytes(12).toString('base64url')}` };
  const passwordHash = await hash(user.password, { type: argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
  await withDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE bodhinox_auth');
    await db.query('INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,$3,$4,NOW())', [user.id, user.email, `E2E rules ${role}`, passwordHash]);
    await db.query('INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,$3)', [workspace.accountId, user.id, role]);
    await db.query('INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1,$2,$3,$4,$5)', [user.id, `E2E rules ${role}`, user.email, workspace.accountId, role]);
    await db.query('COMMIT');
  });
  return user;
}

/** An answered call of a saved contact, with a chat, so that an agent sees it too. */
const seedCall = (name: string, phone: string) => withDb(async (db) => {
  const contact = (await db.query<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [workspace.accountId, workspace.owner.id, name, phone])).rows[0].id;
  const chat = (await db.query<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','Hello',now()) RETURNING id",
    [workspace.accountId, workspace.owner.id, contact])).rows[0].id;
  return (await db.query<{ id: string }>(
    `INSERT INTO voice_calls(account_id,channel,direction,status,contact_id,conversation_id,livekit_call_id,language,max_call_seconds,started_at,answered_at,ended_at,duration_seconds,provider_confirmed_at,ended_by,end_reason)
     VALUES($1,'pstn','inbound','completed',$2,$3,$4,'en-IN',300,now() - interval '10 minutes',now() - interval '9 minutes',now() - interval '8 minutes',60,now(),'caller','caller_hung_up') RETURNING id`,
    [workspace.accountId, contact, chat, `e2e_${randomUUID()}`])).rows[0].id;
});

test.beforeAll(async () => {
  workspace = await seedWorkspace('voice-rules');
  admin = await seedMember('admin');
  agent = await seedMember('agent');
  await sql(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES($1, '{"voice_agent":true}'::jsonb, '{"voice_lines":1}'::jsonb, 'e2e voice rules', 'e2e@example.invalid')`, [workspace.accountId]);
  adminsCall = await seedCall(`Asha ${run}`, callerPhone);
  agentsCall = await seedCall(`Ravi ${run}`, agentsPhone);
  await sql("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'complaint')", [workspace.accountId, blocked]);
});
test.afterAll(async () => {
  if (workspace) await removeWorkspaces([workspace.accountId], [workspace.owner.id, ...[admin, agent].filter(Boolean).map((user) => user.id)]);
});

const terms = (page: Page) => page.getByTestId('voice-terms'), dnc = (page: Page) => page.getByTestId('voice-dnc'), complaints = (page: Page) => page.getByTestId('voice-complaints');
async function openRules(page: Page) {
  await page.goto('/settings?tab=voice');
  await expect(dnc(page).locator('[data-rules-row]').first()).toBeVisible({ timeout: 60_000 });
  await expect(terms(page)).toBeVisible();
}
async function openCall(page: Page, id: string) {
  await page.goto(`/inbox/calls/ai/${id}`);
  await expect(page.locator('[data-call-rules]')).toBeVisible({ timeout: 60_000 });
}

test('an admin cannot accept the calling terms; the owner reads and accepts them', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await login(other, admin);
    await openRules(other);
    await expect(terms(other)).toContainText('Version e2e-1 is not accepted yet.');
    await expect(terms(other)).toContainText('Only the workspace owner can accept them.');
    await expect(terms(other).getByRole('button')).toHaveCount(0);
  } finally { await context.close(); }

  await login(page, workspace.owner);
  await openRules(page);
  const opened = page.waitForEvent('popup');
  await terms(page).getByRole('link', { name: 'Read the terms (opens in a new tab)' }).click();
  const text = await opened;
  await expect(text.getByRole('heading', { name: 'Invented calling terms' })).toBeVisible({ timeout: 60_000 });
  await text.close();
  await terms(page).getByRole('button', { name: 'I have read the terms and accept them' }).click();
  await expect(terms(page).locator('[data-voice-terms="accepted"]')).toBeFocused({ timeout: 40_000 });
  await openRules(page);
  await expect(terms(page)).toContainText('Version e2e-1 was accepted on');
  expect((await sql('SELECT version, accepted_by FROM voice_terms_acceptances WHERE account_id = $1', [workspace.accountId])).rows).toEqual([{ version: 'e2e-1', accepted_by: workspace.owner.id }]);
});

test('an admin puts a number on the do-not-call list and takes it off after a question', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, admin);
  await openRules(page);
  const phone = page.getByLabel('Number to add'), row = dnc(page).locator('[data-dnc-source="staff"]');
  // A number of a complaint stays.
  const kept = dnc(page).locator('[data-dnc-source="complaint"]');
  await expect(kept).toContainText('Only our support team can take this number off');
  await expect(kept.getByRole('button')).toHaveCount(0);

  await phone.fill('98765 43210');
  await page.keyboard.press('Enter');
  await expect(dnc(page).getByRole('alert')).toHaveText('Enter the whole number with + and the country code, without brackets, and check the digits.', { timeout: 40_000 });
  await expect(phone).toBeFocused();
  await expect(phone).toHaveValue('98765 43210');
  await phone.fill('+91 98765 43210');
  await page.keyboard.press('Enter');
  await expect(row).toContainText('+919876543210', { timeout: 40_000 });
  await expect(phone).toHaveValue('');

  await row.getByRole('button', { name: 'Take off +919876543210' }).click();
  await confirmInApp(page, 'Cancel');
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'Take off +919876543210' }).click();
  await confirmInApp(page, 'They asked, take it off');
  await expect(row).toHaveCount(0, { timeout: 40_000 });
  await expect(kept).toHaveCount(1);
  expect((await sql("SELECT removed_by FROM voice_dnc_entries WHERE account_id = $1 AND phone_number = '919876543210'", [workspace.accountId])).rows).toEqual([{ removed_by: admin.id }]);
});

test('an agent puts the caller of a call on the list, and sees no complaints', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, agent);
  await openCall(page, agentsCall);
  const rules = page.locator('[data-call-rules]');
  await expect(rules.getByRole('button')).toHaveText(['Do not call this number']);
  await rules.getByRole('button').click();
  await expect(rules).toHaveAttribute('data-call-rules', 'listed', { timeout: 40_000 });
  await expect(rules).toBeFocused();
  await expect(rules).toContainText('The number this contact has now is on the list. If it was changed since the call, an admin can add the old one in Settings, AI phone calls.');
  await expect(rules.getByRole('button')).toHaveCount(0);
  await openCall(page, agentsCall);
  await expect(rules).toContainText('On the do-not-call list');
});

test('an admin records a complaint from a call, which lists the number, and closes it in Settings', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, admin);
  await openCall(page, adminsCall);
  const rules = page.locator('[data-call-rules]'), kind = page.getByRole('combobox', { name: 'What is it about?' });
  await rules.getByRole('button', { name: 'Record a complaint' }).click();
  await expect(kind).toBeFocused();
  await rules.getByRole('button', { name: 'Save complaint' }).click();
  await expect(rules.getByRole('alert')).toHaveText('Choose what the complaint is about.');
  await pickOption(page, kind, 'Unwanted call');
  await expect(rules).toContainText('The number of this call also goes on the do-not-call list.');
  // Two clicks before the page can grey the button.
  await rules.getByRole('button', { name: 'Save complaint' }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(rules).toHaveAttribute('data-call-rules', 'listed', { timeout: 40_000 });
  expect((await sql('SELECT kind, source, call_id FROM voice_complaints WHERE account_id = $1', [workspace.accountId])).rows).toEqual([{ kind: 'unwanted_call', source: 'caller', call_id: adminsCall }]);
  expect((await sql('SELECT source FROM voice_dnc_entries WHERE account_id = $1 AND phone_number = $2', [workspace.accountId, callerPhone])).rows).toEqual([{ source: 'staff' }]);

  // A hidden number: a complaint, and nothing about the list.
  await sql('UPDATE voice_calls SET contact_id = NULL, remote_phone = NULL WHERE id = $1', [adminsCall]);
  await openCall(page, adminsCall);
  await expect(rules.getByRole('button')).toHaveText(['Record a complaint']);
  await expect(rules).not.toContainText('On the do-not-call list');

  await openRules(page);
  const open = complaints(page).locator('[data-complaint="open"]');
  await expect(open.getByRole('link', { name: 'Open call' })).toHaveAttribute('href', `/inbox/calls/ai/${adminsCall}`);
  await expect(dnc(page)).toContainText(`+${callerPhone}`);
  await open.getByRole('button', { name: 'Close complaint' }).click();
  await expect(open.getByRole('button', { name: 'Close complaint' })).toBeDisabled();
  await pickOption(page, page.getByRole('combobox', { name: 'How did it end?' }), 'Solved');
  await open.getByRole('button', { name: 'Close complaint' }).click();
  await expect(complaints(page).locator('[data-complaint="closed"]')).toContainText('Solved, closed on', { timeout: 40_000 });
  await expect(open).toHaveCount(0);
});

test('the rules mirror in Arabic on a phone, without sideways scrolling', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, admin);
  await openRules(page);
  // Its late requests must not put the language cookie back.
  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);
  await openRules(page);
  await complaints(page).getByRole('button').first().click();
  await expect(page.locator('#voice-complaint-kind')).toBeFocused();
  await mirrored(page);
  await expect(page.locator('#voice-dnc-phone')).toHaveCSS('direction', 'ltr');
  await openCall(page, adminsCall);
  await mirrored(page);
});
