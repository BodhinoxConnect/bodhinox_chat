import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { argon2id, hash } from 'argon2';
import { expect, test, type Page } from '@playwright/test';
import { login, settled, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp, mirrored, pickOption } from './ui';

// ca1-e, ca2-a, ca2-b and ca2-e the screens for AI phone calls (VOICE_AGENT_ENABLED, NEXT_PUBLIC_VOICE_AGENT_ENABLED, VOICE_CAPTURE_ENABLED and
// VOICE_ACTIONS_ENABLED come from scripts/e2e-server.cjs). Calls are seeded straight into the test database, in a workspace of this file's own. No provider is
// contacted: there is no storage, so the recording is a small sound made here (the real route has database tests), and the
// start of a test call and its LiveKit connection are answered here.

test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] } });

const run = randomBytes(4).toString('hex');
const AGENT_NAME = `Mira ${run}`;
let workspace: Workspace;
let agentMember: SeededUser;
let aiAgentId = '';
let lineId = '';
let numberId = '';
let phones = 0;

async function seedAgentMember(accountId: string): Promise<SeededUser> {
  const user: SeededUser = { id: randomUUID(), email: `e2e-${run}-voice-agent@example.invalid`, password: `Aa1!${randomBytes(12).toString('base64url')}` };
  const passwordHash = await hash(user.password, { type: argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
  await withDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE bodhinox_auth');
    await db.query('INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,$3,$4,NOW())', [user.id, user.email, 'E2E voice agent', passwordHash]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [accountId, user.id]);
    await db.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1,$2,$3,$4,'agent')", [user.id, 'E2E voice agent', user.email, accountId]);
    await db.query('COMMIT');
  });
  return user;
}

const seedContact = (name: string) => withDb(async (db) => (await db.query<{ id: string }>(
  'INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
  [workspace.accountId, workspace.owner.id, name, `1420${String(Date.now()).slice(-6)}${phones++ % 10}`])).rows[0].id);

/** A confirmed phone call that the AI answered 10 s after it rang, with two turns and a finished recording. */
async function seedVoiceCall(name: string): Promise<string> {
  const contactId = await seedContact(name);
  return withDb(async (db) => {
    const id = (await db.query<{ id: string }>(
      `INSERT INTO voice_calls(account_id,channel,direction,status,line_id,agent_id,contact_id,livekit_call_id,language,max_call_seconds,
         started_at,answered_at,ended_at,duration_seconds,provider_confirmed_at,ended_by,end_reason)
       VALUES($1,'pstn','inbound','completed',$2,$3,$4,$5,'en-IN',300,
         now() - interval '10 minutes',now() - interval '10 minutes' + interval '10 seconds',now() - interval '8 minutes',110,now(),'caller','caller_hung_up') RETURNING id`,
      [workspace.accountId, lineId, aiAgentId, contactId, `e2e_${randomUUID()}`])).rows[0].id;
    await db.query(
      `INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content,language,started_ms)
       VALUES($1,$2,0,'agent','You are speaking with the AI assistant.','en-IN',11000),($1,$2,1,'caller','Is the clinic <b>open</b> today?','en-IN',15000)`,
      [workspace.accountId, id]);
    await db.query(
      `INSERT INTO voice_call_recordings(account_id,call_id,status,mime_type,byte_size,duration_seconds,upload_expires_at,ready_at)
       VALUES($1,$2,'ready','audio/ogg',1000,110,now(),now())`, [workspace.accountId, id]);
    return id;
  });
}

/** What the AI took from a call: a summary, and a city for a contact that has another one. */
async function seedCapture(callId: string, currentCity: string) {
  await withDb(async (db) => {
    await db.query('UPDATE contacts SET city=$2 WHERE id=(SELECT contact_id FROM voice_calls WHERE id=$1)', [callId, currentCity]);
    await db.query(
      `INSERT INTO voice_call_summaries(account_id,call_id,summary,outcome,sentiment,callback_at)
       VALUES($1,$2,'The caller asked if the clinic is open and wants a call back.','callback','positive',now() + interval '1 day')`, [workspace.accountId, callId]);
    await db.query(
      `INSERT INTO voice_captured_fields(account_id,call_id,field,proposed_value,old_value,confidence,turns,quote,reason)
       VALUES($1,$2,'city','Pune',$3,0.9,'{1}','I live in <b>Pune</b> now','different'),
             ($1,$2,'email','asha.with.a.very.long.address.for.a.small.phone@example.invalid',NULL,0.6,'{1}','my email is asha','low_confidence')`,
      [workspace.accountId, callId, currentCity]);
  });
}

/** Two seconds of a quiet tone as a WAV file, which the test browser can play. */
function tone(): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * 2 * 2);
  for (let i = 0; i < rate * 2; i++) data.writeInt16LE(Math.round(Math.sin(i / 4) * 2000), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const rowOf = (page: Page, id: string) => page.locator(`[data-call-row="${id}"]`);

/** Opens the "Phone calls" tab of the seeded agent. A press on the card opens the editor. */
async function openPhoneCallsTab(page: Page) {
  await page.goto('/agents?tab=agents');
  await page.locator('li').filter({ hasText: AGENT_NAME }).getByText(AGENT_NAME, { exact: true }).first().click({ timeout: 60_000 });
  await page.locator('[data-agent-calls-tab]').click({ timeout: 40_000 });
  await expect(page.locator('#agent-calls-form')).toBeVisible({ timeout: 60_000 });
}

test.beforeAll(async () => {
  workspace = await seedWorkspace('voice-calls');
  agentMember = await seedAgentMember(workspace.accountId);
  await withDb(async (db) => {
    await db.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"voice_agent":true}'::jsonb, '{}'::jsonb, 'e2e voice calls', 'e2e@example.invalid')`, [workspace.accountId]);
    aiAgentId = (await db.query<{ id: string }>(
      "INSERT INTO ai_agents(account_id,name,role,instructions,enabled,is_default) VALUES($1,$2,'general','Help callers.',true,true) RETURNING id",
      [workspace.accountId, AGENT_NAME])).rows[0].id;
    lineId = (await db.query<{ id: string }>(
      "INSERT INTO voice_lines(account_id,label,phone_number,agent_id) VALUES($1,'Front desk',$2,$3) RETURNING id",
      [workspace.accountId, `1421${String(Date.now()).slice(-7)}`, aiAgentId])).rows[0].id;
    numberId = (await db.query<{ id: string }>(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name)
       VALUES($1,$2,$3,'unused','connected','WhatsApp line') RETURNING id`, [workspace.accountId, workspace.owner.id, `e2evoice${run}`])).rows[0].id;
  });
});
test.afterAll(async () => {
  if (workspace) await removeWorkspaces([workspace.accountId], [workspace.owner.id, ...(agentMember ? [agentMember.id] : [])]);
});

test('an admin sees both kinds of call in one list, reads and plays an AI call, and deletes it', async ({ page }) => {
  test.setTimeout(300_000);
  const voiceName = `Voice ${run}`;
  const callId = await seedVoiceCall(voiceName);
  const contactId = await seedContact(`WhatsApp ${run}`);
  const whatsappId = await withDb(async (db) => (await db.query<{ id: string }>(
    `INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,started_at,ended_at,last_event_at)
     VALUES($1,$2,$3,'inbound','missed',$4,now() - interval '30 minutes',now() - interval '29 minutes',now()) RETURNING id`,
    [workspace.accountId, numberId, `wacid.e2e.voice.${run}`, contactId])).rows[0].id);
  await page.route('**/api/voice/calls/*/recording', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: tone() }));

  await login(page, workspace.owner);
  await page.goto('/inbox');
  await page.locator('[data-calls-link], [data-rail-item="calls"]').first().click({ timeout: 60_000 });
  await expect(page).toHaveURL(/\/inbox\/calls$/, { timeout: 60_000 });
  await expect(rowOf(page, callId)).toContainText(voiceName, { timeout: 60_000 });
  // The AI call is the newer one.
  const order = await page.locator('[data-call-row]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-call-row')));
  expect(order.indexOf(callId)).toBeLessThan(order.indexOf(whatsappId));
  expect(order).toContain(whatsappId);

  await pickOption(page, page.getByRole('combobox', { name: 'Call type' }), 'WhatsApp calls');
  await expect(rowOf(page, callId)).toHaveCount(0);
  await expect(rowOf(page, whatsappId)).toBeVisible();
  await pickOption(page, page.getByRole('combobox', { name: 'Call type' }), 'AI calls');
  await expect(rowOf(page, whatsappId)).toHaveCount(0);
  await rowOf(page, callId).locator('[data-voice-call-open]').click();
  await expect(page).toHaveURL(new RegExp(`/inbox/calls/ai/${callId}$`), { timeout: 60_000 });

  await expect(page.locator('[data-voice-caller]')).toHaveText(voiceName, { timeout: 60_000 });
  await expect(page.locator('[data-voice-call-result]')).toHaveText('Answered');
  await page.locator('[data-voice-transcript-toggle]').click();
  const turns = page.locator('[data-voice-turn]');
  await expect(turns).toHaveCount(2, { timeout: 60_000 });
  // Counted from the answer, as the audio is; and what the caller said stays text.
  await expect(turns.nth(1)).toContainText('0:05');
  await expect(turns.nth(1)).toContainText('Is the clinic <b>open</b> today?');
  const audits = await withDb(async (db) => (await db.query('SELECT 1 FROM audit_logs WHERE account_id=$1 AND action=$2 AND resource_id=$3',
    [workspace.accountId, 'voice.transcript.viewed', callId])).rowCount);
  expect(audits).toBe(1);

  await page.locator('[data-call-recording-play]').click();
  await expect.poll(() => page.locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 20_000 }).toBeGreaterThan(0);

  await page.locator('[data-voice-call-delete]').click();
  await confirmInApp(page, 'Delete call');
  // The message goes after 4 seconds, so it is looked for before the slower address.
  await expect(page.getByText('Call deleted')).toBeVisible();
  await expect(page).toHaveURL(/\/inbox\/calls$/, { timeout: 60_000 });
  await expect(rowOf(page, whatsappId)).toBeVisible({ timeout: 60_000 });
  await expect(rowOf(page, callId)).toHaveCount(0);
  await page.goto(`/inbox/calls/ai/${callId}`);
  await expect(page.locator('[data-voice-call-problem="gone"]')).toBeVisible({ timeout: 60_000 });
});

test('an agent does not see a phone call without a chat, in the list or by its address', async ({ page }) => {
  test.setTimeout(180_000);
  const name = `Private ${run}`;
  const callId = await seedVoiceCall(name);
  await login(page, agentMember);
  await page.goto('/inbox/calls');
  await pickOption(page, page.getByRole('combobox', { name: 'Call type' }), 'AI calls');
  await expect(page.getByText('AI calls without a chat are shown to admins only.')).toBeVisible({ timeout: 60_000 });
  await expect(rowOf(page, callId)).toHaveCount(0);
  await page.goto(`/inbox/calls/ai/${callId}`);
  await expect(page.locator('[data-voice-call-problem="gone"]')).toContainText('This call was not found', { timeout: 60_000 });
  await expect(page.getByText(name)).toHaveCount(0);
});

test('an agent reads the phone call settings of an AI agent without changing them, and can start a test call', async ({ page }) => {
  test.setTimeout(180_000);
  await stubTestCalls(page);
  await login(page, agentMember);
  await page.goto('/agents?tab=agents');
  const card = page.locator('li').filter({ hasText: AGENT_NAME });
  await card.locator('[data-agent-calls-open]').click({ timeout: 60_000 });
  await expect(page.locator('#agent-calls-greeting')).toBeDisabled({ timeout: 60_000 });
  await expect(page.locator('[data-agent-calls-save]')).toHaveCount(0);
  await expect(page.locator('#agent-calls-test-start')).toBeEnabled({ timeout: 40_000 });
});

test('turning AI calls on with recording needs the confirmation, and stays after a reload', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, workspace.owner);
  await page.goto('/settings?tab=voice');
  const enabled = page.locator('[data-voice-enabled]');
  await expect(enabled).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
  await enabled.click();
  const consent = page.locator('[data-voice-consent]');
  await expect(consent).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('region', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#voice-consent-error')).toBeVisible();
  await expect(consent).toBeFocused();
  expect(await withDb(async (db) => (await db.query('SELECT 1 FROM voice_settings WHERE account_id=$1 AND enabled', [workspace.accountId])).rowCount)).toBe(0);
  await consent.click();
  await page.getByRole('region', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible({ timeout: 40_000 });
  await page.reload();
  await expect(enabled).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
  await expect(page.locator('[data-voice-consent-by]')).toBeVisible();
});

test('the Phone calls tab of an agent saves its language and greeting', async ({ page }) => {
  test.setTimeout(180_000);
  const greeting = `How can I help you today? ${run}`;
  await login(page, workspace.owner);
  await openPhoneCallsTab(page);
  await pickOption(page, page.locator('#agent-calls-language'), 'Telugu');
  await page.locator('#agent-calls-greeting').fill(greeting);
  // Going to the other tab and back keeps what is typed, in both forms.
  await page.getByRole('tab', { name: 'General' }).click();
  await page.locator('#agent-name').fill(`${AGENT_NAME} draft`);
  await page.locator('[data-agent-calls-tab]').click();
  await expect(page.locator('#agent-calls-greeting')).toHaveValue(greeting);
  await page.getByRole('tab', { name: 'General' }).click();
  await expect(page.locator('#agent-name')).toHaveValue(`${AGENT_NAME} draft`);
  await page.locator('[data-agent-calls-tab]').click();
  await page.locator('[data-agent-calls-save]').click();
  await expect(page.getByText('Phone call settings saved')).toBeVisible({ timeout: 40_000 });
  await page.reload();
  await openPhoneCallsTab(page);
  await expect(page.locator('#agent-calls-language')).toContainText('Telugu');
  await expect(page.locator('#agent-calls-greeting')).toHaveValue(greeting);
});

/** The server says tests are set up, and answers a start with a room that does not exist. Counts the starts. */
async function stubTestCalls(page: Page) {
  const seen = { starts: 0, ends: 0 };
  const callId = randomUUID();
  await page.route('**/api/voice/test-calls', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { available: true } });
    seen.starts++;
    await route.fulfill({ status: 201, json: { call_id: callId, url: 'wss://e2e-only.livekit.cloud', token: 'e2e.not.a-token', expires_in: 120, max_call_seconds: 300 } });
  });
  await page.route(`**/api/voice/test-calls/${callId}/end`, async (route) => {
    seen.ends++;
    await route.fulfill({ json: { ended: true } });
  });
  await page.routeWebSocket(/livekit\.cloud/, (socket) => { void socket.close(); });
  await page.route(/livekit\.cloud/, (route) => route.abort());
  return seen;
}

test('a test call that cannot connect says so and can be started again', async ({ page }) => {
  test.setTimeout(240_000);
  const seen = await stubTestCalls(page);
  await login(page, workspace.owner);
  await openPhoneCallsTab(page);
  const panel = page.locator('[data-test-call]');
  const start = page.locator('#agent-calls-test-start');
  for (const count of [1, 2]) {
    await start.click();
    await expect.poll(() => seen.starts, { timeout: 40_000 }).toBe(count);
    await expect(panel).toHaveAttribute('data-test-call', 'failed', { timeout: 60_000 });
    await expect(page.locator('#agent-calls-test-status')).toContainText('Could not connect');
    // The server is told, so the test does not stay open.
    await expect.poll(() => seen.ends, { timeout: 20_000 }).toBe(count);
  }
  await expect(start).toBeEnabled();
});

test('a refused microphone starts no test call', async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
  });
  const seen = await stubTestCalls(page);
  await login(page, workspace.owner);
  await openPhoneCallsTab(page);
  await page.locator('#agent-calls-test-start').click();
  await expect(page.locator('[data-test-call]')).toHaveAttribute('data-test-call', 'failed', { timeout: 40_000 });
  await expect(page.locator('#agent-calls-test-status')).toContainText('The microphone is blocked');
  expect(seen.starts).toBe(0);
});

test('a member approves a captured field only as it is shown, undoes it, and rejects another', async ({ page }) => {
  test.setTimeout(300_000);
  const callId = await seedVoiceCall(`Captured ${run}`);
  await seedCapture(callId, 'Mumbai');
  const contact = () => withDb(async (db) => (await db.query<{ city: string | null; email: string | null }>(
    'SELECT city, email FROM contacts WHERE id=(SELECT contact_id FROM voice_calls WHERE id=$1)', [callId])).rows[0]);
  await login(page, workspace.owner);
  await page.goto('/calling-agent');
  await page.locator('[data-calling-link="captures"]').click({ timeout: 60_000 });
  await expect(page).toHaveURL(/\/calling-agent\/captures$/, { timeout: 60_000 });
  await expect(page.locator('[data-capture-waiting]')).toHaveAttribute('data-capture-waiting', '2', { timeout: 60_000 });
  const row = (label: string) => page.locator('[data-captured-field]').filter({ has: page.getByRole('heading', { name: label, exact: true }) });
  const city = row('City');
  await expect(city.locator('[data-capture-quote]')).toHaveText('I live in <b>Pune</b> now');
  await expect(city.locator('[data-capture-replaces]')).toContainText('Approving replaces “Mumbai”');

  // The contact changes while the page is open: nothing is written, the new value shows, and the person decides again.
  await withDb((db) => db.query("UPDATE contacts SET city='Nagpur' WHERE id=(SELECT contact_id FROM voice_calls WHERE id=$1)", [callId]));
  await city.locator('[data-capture-action="approve"]').click();
  await expect(city.locator('[data-capture-problem="changed"]')).toBeVisible({ timeout: 60_000 });
  await expect(city.locator('[data-capture-current]')).toHaveText('Nagpur');
  expect((await contact()).city).toBe('Nagpur');
  await city.locator('[data-capture-action="approve"]').click();
  await expect(city).toHaveAttribute('data-capture-state', 'approved', { timeout: 40_000 });
  await expect(city).toBeFocused();
  await expect(page.locator('[data-capture-waiting]')).toHaveAttribute('data-capture-waiting', '1');
  expect((await contact()).city).toBe('Pune');

  await page.goto('/settings?tab=needs-review');
  const review = page.locator(`a[href="/inbox/calls/ai/${callId}"]`);
  await expect(review).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: 'Was sent' })).toHaveCount(0);
  await review.click();
  await expect(page.locator('[data-voice-summary]')).toContainText('Wants a call back', { timeout: 60_000 });
  await city.locator('[data-capture-action="undo"]').click();
  await expect(city).toHaveAttribute('data-capture-state', 'undone', { timeout: 40_000 });
  await row('Email').locator('[data-capture-action="reject"]').click();
  await expect(row('Email')).toHaveAttribute('data-capture-state', 'rejected', { timeout: 40_000 });
  expect(await contact()).toEqual({ city: 'Nagpur', email: null });
  await expect(page.locator('[data-capture-action]')).toHaveCount(0);
});

test('an owner opens an AI call from the chat, and approves a value in the contact panel', async ({ page }) => {
  test.setTimeout(300_000);
  const callId = await seedVoiceCall(`Chat ${run}`);
  await seedCapture(callId, 'Mumbai');
  const label = `Area ${run}`;
  await withDb(async (db) => {
    const id = (await db.query<{ id: string }>("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,'text') RETURNING id", [workspace.accountId, workspace.owner.id, label])).rows[0].id;
    await db.query(`INSERT INTO voice_captured_fields(account_id,call_id,field,proposed_value,old_value,confidence,turns,quote,reason)
      VALUES($1,$2,$3,'Lake View',NULL,0.6,'{1}','near Lake View','low_confidence')`, [workspace.accountId, callId, `custom:${id}`]);
  });
  const chat = await withDb(async (db) => {
    const id = (await db.query<{ id: string }>(
      `INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status,last_message_text,last_message_at)
       SELECT account_id,$2,contact_id,$3,'open','Hello',now() FROM voice_calls WHERE id=$1 RETURNING id`, [callId, workspace.owner.id, numberId])).rows[0].id;
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','Hello',now() - interval '1 hour')",
      [workspace.accountId, id]);
    return id;
  });
  const viewed = (only = '') => withDb(async (db) => (await db.query(`SELECT 1 FROM audit_logs WHERE account_id=$1 AND action='voice.capture.viewed' ${only}`, [workspace.accountId])).rowCount ?? 0);
  const city = () => withDb(async (db) => (await db.query<{ city: string }>('SELECT city FROM contacts WHERE id=(SELECT contact_id FROM voice_calls WHERE id=$1)', [callId])).rows[0].city);

  await login(page, workspace.owner);
  await page.goto(`/inbox?c=${chat}`);
  const card = page.locator('[data-call-line][data-call-kind="voice"]').filter({ visible: true });
  await expect(card).toHaveCount(1, { timeout: 60_000 });
  await expect(card).toContainText('Incoming phone call · Answered');
  // Nothing that was said in the call.
  await expect(card).not.toContainText('clinic');

  const before = await viewed();
  const section = page.locator('[data-panel-section="from-calls"]').filter({ visible: true });
  await page.locator('[data-thread-panel]').click();
  await expect(section.locator('[data-from-calls-count]')).toHaveAttribute('data-from-calls-count', '3', { timeout: 60_000 });
  await expect(section.locator('[data-captured-field]')).toHaveCount(0);
  expect(await viewed()).toBe(before);
  await section.locator('summary').click();
  const row = section.locator('[data-captured-field]').filter({ has: page.getByRole('heading', { name: 'City', exact: true }) });
  await expect(row.locator('[data-capture-value]')).toHaveText('Pune', { timeout: 60_000 });
  // One row per member in 5 minutes: an earlier test may have written it.
  expect(await viewed("AND resource_id='waiting' AND created_at > now() - interval '5 minutes'")).toBeGreaterThan(0);
  await row.locator('[data-capture-action="approve"]').click();
  await expect(row).toHaveAttribute('data-capture-state', 'approved', { timeout: 40_000 });
  await expect(section.locator('[data-from-calls-count]')).toHaveAttribute('data-from-calls-count', '2');
  expect(await city()).toBe('Pune');
  // A custom field changes in the same panel at once.
  const details = page.locator('[data-panel-section="details"]').filter({ visible: true });
  await expect(details).not.toContainText('Lake View');
  await section.locator('[data-captured-field]').filter({ has: page.getByRole('heading', { name: label, exact: true }) }).locator('[data-capture-action="approve"]').click();
  await expect(details).toContainText('Lake View', { timeout: 40_000 });

  // On this width the panel is a dialog over the chat.
  await page.keyboard.press('Escape');
  await expect(section).toHaveCount(0);
  await card.locator('[data-voice-call-open]').click();
  await expect(page).toHaveURL(new RegExp(`/inbox/calls/ai/${callId}$`), { timeout: 60_000 });
  await expect(page.locator('[data-voice-call-result]')).toHaveText('Answered', { timeout: 60_000 });
});

test('an admin chooses what the AI listens for; an agent only sees it', async ({ page }) => {
  test.setTimeout(180_000);
  await stubTestCalls(page);
  await login(page, workspace.owner);
  await openPhoneCallsTab(page);
  const city = page.locator('[data-capture-option="city"]');
  await expect(page.locator('[data-capture-auto]')).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
  await expect(page.locator('[data-capture-save]')).toBeDisabled();
  await city.click();
  await page.locator('[data-capture-save]').click();
  await expect(page.getByText('Captured details settings saved')).toBeVisible({ timeout: 40_000 });
  await page.reload();
  await openPhoneCallsTab(page);
  await expect(city).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
  await expect(page.locator('[data-capture-auto]')).toHaveAttribute('aria-checked', 'false');
  await page.context().clearCookies();
  await login(page, agentMember);
  await page.goto('/agents?tab=agents');
  await page.locator('li').filter({ hasText: AGENT_NAME }).locator('[data-agent-calls-open]').click({ timeout: 60_000 });
  await expect(city).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
  await expect(city).toBeDisabled();
  await expect(page.locator('[data-capture-save]')).toHaveCount(0);
});

test('an admin turns on what the AI may do in a call; an agent only sees it', async ({ page }) => {
  test.setTimeout(180_000);
  await stubTestCalls(page);
  await login(page, workspace.owner);
  await openPhoneCallsTab(page);
  const handOff = page.locator('[data-action-option="hand_off"]');
  const turnedOn = page.locator('[data-action-option][aria-checked="true"]');
  await expect(handOff).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
  await expect(turnedOn).toHaveCount(0);
  await expect(page.locator('[data-action-save]')).toBeDisabled();
  // With the keyboard, by its name.
  await page.getByRole('switch', { name: 'Hand off to staff' }).press('Space');
  await expect(handOff).toHaveAttribute('aria-checked', 'true');
  await page.locator('[data-action-save]').click();
  await expect(page.getByText('Call actions saved')).toBeVisible({ timeout: 40_000 });
  await page.reload();
  await openPhoneCallsTab(page);
  await expect(handOff).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
  await expect(turnedOn).toHaveCount(1);
  await page.context().clearCookies();
  await login(page, agentMember);
  await page.goto('/agents?tab=agents');
  await page.locator('li').filter({ hasText: AGENT_NAME }).locator('[data-agent-calls-open]').click({ timeout: 60_000 });
  await expect(handOff).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
  await expect(handOff).toBeDisabled();
  await expect(page.locator('[data-action-save]')).toHaveCount(0);
});

test('the screens mirror in Arabic on a phone, without sideways scrolling', async ({ page }) => {
  test.setTimeout(300_000);
  const arabic = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'messages/ar.json'), 'utf8')) as { AiStudio?: { agents?: { edit?: string } } };
  const callId = await seedVoiceCall(`Arabic ${run}`);
  await seedCapture(callId, 'Delhi');
  await page.setViewportSize({ width: 390, height: 844 });
  // The widest badges a row can have: nobody could ask the phone company, and our side failed.
  await withDb((db) => db.query(
    `INSERT INTO voice_calls(account_id,channel,direction,status,line_id,agent_id,livekit_call_id,max_call_seconds,started_at,answered_at,ended_at,end_reason)
     VALUES($1,'pstn','inbound','failed',$2,$3,$4,300,now() - interval '20 minutes',now() - interval '19 minutes',now() - interval '18 minutes','service_error')`,
    [workspace.accountId, lineId, aiAgentId, `e2e_${randomUUID()}`]));
  await login(page, workspace.owner);
  await page.goto('/inbox/calls');
  await expect(rowOf(page, callId)).toBeVisible({ timeout: 60_000 });
  for (const box of await page.locator('[data-voice-call-open]').evaluateAll((links) => links.map((link) => link.getBoundingClientRect().right)))
    expect(box, 'the link of a row is not cut off').toBeLessThanOrEqual(390);
  // Its late requests must not put the language cookie back.
  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  // For the whole site, as the app's own cookie is: the page's address would limit it to /inbox, beside that one.
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);

  await page.goto('/inbox/calls');
  await expect(rowOf(page, callId)).toBeVisible({ timeout: 60_000 });
  await mirrored(page);

  await page.goto(`/inbox/calls/ai/${callId}`);
  await page.locator('[data-voice-transcript-toggle]').click({ timeout: 60_000 });
  // The caller stands at the start, which is the right side here; the AI at the end.
  const caller = (await page.locator('[data-voice-turn="caller"]').boundingBox())!;
  const ai = (await page.locator('[data-voice-turn="agent"]').boundingBox())!;
  expect(caller.x + caller.width).toBeGreaterThan(ai.x + ai.width);
  await expect(page.locator('[data-captured-field]')).toHaveCount(2);
  await mirrored(page);

  await page.goto('/settings?tab=voice');
  await expect(page.locator('[data-voice-enabled]')).toBeVisible({ timeout: 60_000 });
  await mirrored(page);

  await page.goto('/calling-agent/captures');
  await expect(page.locator('[data-captured-field]').first()).toBeVisible({ timeout: 60_000 });
  await mirrored(page);

  await openPhoneCallsTab(page);
  await expect(page.locator('[data-capture-settings]')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-action-settings]')).toBeVisible({ timeout: 60_000 });
  await mirrored(page);
  // Reachable without a second sheet: the Save button is part of the tab.
  await expect(page.locator('[data-agent-calls-save]')).toBeInViewport();
});

test('the left menu has Calling agent, whose page opens the calls and, for an admin only, the settings', async ({ page }) => {
  await login(page, workspace.owner);
  const menu = page.locator('[data-nav-section="calling"]');
  await expect(menu).toHaveText('Calling agent');
  await menu.click();
  // The first visit compiles the page.
  await expect(page).toHaveURL(/\/calling-agent$/, { timeout: 40_000 });
  await expect(page.locator('h1')).toHaveText('Calling agent');
  await page.locator('[data-calling-link="settings"]').click();
  await expect(page).toHaveURL(/\/settings\?tab=voice$/);
  await page.goto('/calling-agent');
  await page.locator('[data-calling-link="calls"]').click();
  await expect(page).toHaveURL(/\/inbox\/calls$/);
  await page.context().clearCookies();
  await login(page, agentMember);
  await page.goto('/calling-agent');
  await expect(page.locator('[data-calling-link]')).toHaveCount(3);
});
