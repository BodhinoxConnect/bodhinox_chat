// v1.1-d on PostgreSQL: when the AI hands a chat over (the real pauseConversationForStaff
// with the worker data client) and nobody is assigned, owners, admins and agents who may
// see the chat's channel get one 'handoff_unassigned' notification (viewers and
// channel-limited agents of another number do not), one 'inbox.handoff_reminder' job is
// queued per handoff, and the reminder goes out once only while the chat is still
// unassigned, unanswered and paused by that handoff. No customer content is stored in the
// alerts or the job, and another workspace sees and receives nothing. Runs against the
// disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { pauseConversationForStaff } from '@/lib/ai/handoff';
import { databaseAdmin } from '@/lib/automations/admin-client';
import { setMemberChannels } from './channel-access';
import { alertHandoffUnassigned, runHandoffReminder } from './handoff-reminder';
import { saveInboxSettings, type InboxSettingsInput } from './inbox-settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA: string = randomUUID(), accountB: string = randomUUID();
const ownerA: string = randomUUID(), adminA = randomUUID(), freeA = randomUUID(), limitedA = randomUUID(), viewerA = randomUUID();
const noInAppA = randomUUID(), noPushA = randomUUID(), ownerB = randomUUID(), agentB = randomUUID();
const users = [ownerA, adminA, freeA, limitedA, viewerA, noInAppA, noPushA, ownerB, agentB];
const wa1 = randomUUID(), wa2 = randomUUID(), waB = randomUUID();
const asAdmin: TenantContext & { userId: string } = { accountId: accountA, userId: adminA, role: 'admin' };
const seed = String(Date.now()).slice(-8);
const MARKER = `zq${seed}secret-order-text`;
const ALERT = 'A chat is waiting for a person';
const REMINDER = 'A chat is still waiting for a person';
let owner: pg.Client;
let phone = 0;

/** Every value 20270202100000_nothing_fails_silently allowed; the new checks must keep them all. */
const OLD_TYPES = ['conversation_assigned', 'whatsapp_number_health', 'payment_received', 'assigned_message', 'mention', 'sla_breach',
  'campaign_finished', 'template_rejected', 'billing', 'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
  'low_stock', 'payment_exception', 'instagram_account_health', 'automation_notice', 'webhook_disabled', 'appointment_no_show',
  'support_update', 'flow_failed'];
const OLD_EVENTS = ['assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
  'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice', 'webhook_disabled',
  'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed'];

async function newContact(account = accountA, user = ownerA, name: string | null = `Asha ${seed}`): Promise<{ id: string; phone: string }> {
  const number = `9197${seed}${String(phone++).padStart(2, '0')}`;
  const id = (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [account, user, number, name])).rows[0].id as string;
  return { id, phone: number };
}

/** A WhatsApp chat with one customer message carrying the marker. */
async function chat(wa: string, opts: { account?: string; user?: string; name?: string | null } = {}) {
  const account = opts.account ?? accountA, user = opts.user ?? ownerA;
  const contact = await newContact(account, user, opts.name === undefined ? `Asha ${seed}` : opts.name);
  const id = (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,last_message_at)
      VALUES($1,$2,$3,'whatsapp',$4,now()) RETURNING id`, [account, user, contact.id, wa])).rows[0].id as string;
  await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
    VALUES($1,$2,'customer','text',$3)`, [account, id, `${MARKER} please call me`]);
  return { id, contactId: contact.id, phone: contact.phone };
}

const handoff = (conversationId: string, contactId: string, handoffAgentId?: string, account = accountA) =>
  pauseConversationForStaff(databaseAdmin({ accountId: account, userId: ownerA, role: 'owner' }),
    { accountId: account, conversationId, contactId, summary: 'Needs a person', handoffAgentId });

async function storedHandoffAt(conversationId: string): Promise<string> {
  const at = (await owner.query('SELECT ai_handoff_at FROM conversations WHERE id=$1', [conversationId])).rows[0].ai_handoff_at as Date;
  return at.toISOString();
}

/** A chat handed over with nobody assigned, and its reminder payload. */
async function pending(wa = wa2) {
  const c = await chat(wa);
  await handoff(c.id, c.contactId);
  const handoffAt = await storedHandoffAt(c.id);
  return { ...c, handoffAt, payload: { conversationId: c.id, handoffAt } };
}

const recipients = async (conversationId: string, title = ALERT) => (await owner.query(
  `SELECT user_id::text FROM notifications WHERE conversation_id=$1 AND type='handoff_unassigned' AND title=$2 ORDER BY user_id`,
  [conversationId, title])).rows.map((row) => row.user_id as string);
const pushed = async (conversationId: string) => (await owner.query(
  `SELECT user_id::text FROM notification_push_queue WHERE event='handoff_unassigned' AND dedupe_key LIKE $1 ORDER BY user_id`,
  [`handoff-unassigned:${conversationId}:%`])).rows.map((row) => row.user_id as string);
const reminderJobs = async (conversationId: string) => (await owner.query(
  `SELECT tenant_id::text, payload, (extract(epoch FROM (run_at - now())) / 60)::float8 AS minutes FROM jobs
   WHERE type='inbox.handoff_reminder' AND payload->>'conversationId'=$1`, [conversationId])).rows as
  { tenant_id: string; payload: Record<string, unknown>; minutes: number }[];
const setReminder = (minutes: number) => owner.query(`INSERT INTO workspace_inbox_settings(account_id,handoff_reminder_minutes) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET handoff_reminder_minutes=EXCLUDED.handoff_reminder_minutes`, [accountA, minutes]);
const sorted = (ids: string[]) => [...ids].sort();
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error as { code?: string }).code ?? 'other');

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('unassigned AI handoff alerts on PostgreSQL (v1.1-d)', { timeout: 120_000 }, () => {
  // Members who may see a chat on number two: everyone but the viewer and the agent limited to number one.
  const toldOnWa2 = () => sorted([ownerA, adminA, freeA, noPushA]);

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Handoff test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Handoff A',$2),($3,'Handoff B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'viewer'),($1,$7,'agent'),($1,$8,'agent'),
      ($9,$10,'owner'),($9,$11,'agent')`,
      [accountA, ownerA, adminA, freeA, limitedA, viewerA, noInAppA, noPushA, accountB, ownerB, agentB]);
    await owner.query(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,display_name,is_default) VALUES
      ($1,$4,$5,$6,'enc','connected','Line one',true),($2,$4,$5,$7,'enc','connected','Line two',false),
      ($3,$8,$9,$10,'enc','connected','B line',true)`,
      [wa1, wa2, waB, accountA, ownerA, `pn-${seed}-h1`, `pn-${seed}-h2`, accountB, ownerB, `pn-${seed}-hb`]);
    await setMemberChannels(asAdmin, limitedA, { mode: 'selected', whatsapp: [wa1], instagram: [] });
    await owner.query(`INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES
      ($1,$2,'handoff_unassigned',false,false,true),($1,$3,'handoff_unassigned',true,false,false)`, [accountA, noInAppA, noPushA]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('tells each eligible member once, respects stored preferences and leaves the pause itself unchanged', async () => {
    const c = await chat(wa2);
    await handoff(c.id, c.contactId);
    const row = (await owner.query(`SELECT bot_paused, ai_autoreply_disabled, ai_handoff_summary, ai_handoff_at IS NOT NULL AS handed,
      assigned_agent_id FROM conversations WHERE id=$1`, [c.id])).rows[0];
    expect(row).toEqual({ bot_paused: true, ai_autoreply_disabled: true, ai_handoff_summary: 'Needs a person', handed: true, assigned_agent_id: null });
    const rows = (await owner.query(`SELECT user_id::text, title, body, link, conversation_id::text, contact_id::text FROM notifications
      WHERE conversation_id=$1 AND type='handoff_unassigned' ORDER BY user_id`, [c.id])).rows;
    expect(rows.map((r) => r.user_id)).toEqual(toldOnWa2());
    for (const r of rows) {
      expect(r).toMatchObject({ title: ALERT, body: `Asha ${seed}`, link: `/inbox?c=${c.id}`, conversation_id: c.id, contact_id: c.contactId });
    }
    // Push on by default; the member who turned it off gets none, the in-app-off member still gets a push.
    expect(await pushed(c.id)).toEqual(sorted([ownerA, adminA, freeA, noInAppA]));
    expect(Number((await owner.query(`SELECT count(*) FROM notification_email_queue WHERE account_id=$1 AND event='handoff_unassigned'`,
      [accountA])).rows[0].count)).toBe(0);
  });

  it('sends nothing and queues no reminder when the handoff agent takes the chat', async () => {
    const c = await chat(wa1);
    await handoff(c.id, c.contactId, freeA);
    expect((await owner.query('SELECT assigned_agent_id::text FROM conversations WHERE id=$1', [c.id])).rows[0].assigned_agent_id).toBe(freeA);
    expect(await recipients(c.id)).toEqual([]);
    expect(await reminderJobs(c.id)).toEqual([]);
  });

  it('alerts when the handoff agent cannot take the chat, without telling that agent', async () => {
    const c = await chat(wa2);
    await handoff(c.id, c.contactId, limitedA);
    expect((await owner.query('SELECT bot_paused, assigned_agent_id FROM conversations WHERE id=$1', [c.id])).rows[0])
      .toEqual({ bot_paused: true, assigned_agent_id: null });
    expect(await recipients(c.id)).toEqual(toldOnWa2());
    expect(await recipients(c.id)).not.toContain(limitedA);
  });

  it('tells a channel-limited agent only about chats on their number', async () => {
    const own = await chat(wa1);
    await handoff(own.id, own.contactId);
    expect(await recipients(own.id)).toEqual(sorted([ownerA, adminA, freeA, limitedA, noPushA]));
    const other = await chat(wa2);
    await handoff(other.id, other.contactId);
    expect(await recipients(other.id)).not.toContain(limitedA);
  });

  it('never duplicates, and skips a handoff time that is not the stored one', async () => {
    const c = await chat(wa1);
    await handoff(c.id, c.contactId);
    const first = await storedHandoffAt(c.id);
    // The second guarded update matches no row (already paused): its alert finds another ai_handoff_at.
    await handoff(c.id, c.contactId);
    expect(await storedHandoffAt(c.id)).toBe(first);
    const told = await recipients(c.id);
    expect(told).toHaveLength(5);
    const input = { accountId: accountA, conversationId: c.id, contactId: c.contactId, handoffAt: first };
    expect(await alertHandoffUnassigned(input)).toBe('alerted');
    expect(await recipients(c.id)).toEqual(told);
    expect(await reminderJobs(c.id)).toHaveLength(1);
    const later = new Date(Date.parse(first) + 1).toISOString();
    expect(await alertHandoffUnassigned({ ...input, handoffAt: later })).toBe('skipped');
    // A chat a person owns: nothing more is sent.
    await owner.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.id, freeA]);
    expect(await alertHandoffUnassigned(input)).toBe('skipped');
    expect(await recipients(c.id)).toEqual(told);
    expect(await reminderJobs(c.id)).toHaveLength(1);
  });

  it('queues one reminder per handoff after the workspace delay (15 by default, none when off)', async () => {
    const c = await pending();
    const jobs = await reminderJobs(c.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].tenant_id).toBe(accountA);
    expect(jobs[0].payload).toEqual(c.payload);
    expect(jobs[0].minutes).toBeGreaterThan(14);
    expect(jobs[0].minutes).toBeLessThan(16);
    await setReminder(30);
    const thirty = await pending();
    const minutes = (await reminderJobs(thirty.id))[0].minutes;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThan(31);
    await setReminder(0);
    const off = await pending();
    expect(await recipients(off.id)).toEqual(toldOnWa2());
    expect(await reminderJobs(off.id)).toEqual([]);
    await setReminder(15);
  });

  it('reminds once while the chat still waits, and never after a person acts', async () => {
    const c = await pending();
    expect(await runHandoffReminder(accountA, c.payload)).toBe('reminded');
    expect(await recipients(c.id, REMINDER)).toEqual(toldOnWa2());
    expect(await runHandoffReminder(accountA, c.payload)).toBe('reminded');
    expect(await recipients(c.id, REMINDER)).toEqual(toldOnWa2());

    const later = (handoffAt: string) => new Date(Date.parse(handoffAt) + 1000);
    const answered = await pending();
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
      VALUES($1,$2,'agent','text','On it',$3)`, [accountA, answered.id, later(answered.handoffAt)]);
    const assigned = await pending();
    await owner.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [assigned.id, freeA]);
    const closed = await pending();
    await owner.query("UPDATE conversations SET status='closed' WHERE id=$1", [closed.id]);
    const resumed = await pending();
    await owner.query('UPDATE conversations SET ai_autoreply_disabled=false WHERE id=$1', [resumed.id]);
    const newer = await pending();
    await owner.query("UPDATE conversations SET ai_handoff_at=ai_handoff_at + interval '1 second' WHERE id=$1", [newer.id]);
    for (const stale of [answered, assigned, closed, resumed, newer]) {
      expect(await runHandoffReminder(accountA, stale.payload)).toBe('stale');
      expect(await recipients(stale.id, REMINDER)).toEqual([]);
    }

    const botOnly = await pending();
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
      VALUES($1,$2,'bot','text','A person will reply soon',$3)`, [accountA, botOnly.id, later(botOnly.handoffAt)]);
    expect(await runHandoffReminder(accountA, botOnly.payload)).toBe('reminded');

    // 'pending' is the inbox's "waiting for the team" state, not a person's answer: still reminded.
    const parked = await pending();
    await owner.query("UPDATE conversations SET status='pending' WHERE id=$1", [parked.id]);
    expect(await runHandoffReminder(accountA, parked.payload)).toBe('reminded');

    const switchedOff = await pending();
    await setReminder(0);
    expect(await runHandoffReminder(accountA, switchedOff.payload)).toBe('off');
    expect(await recipients(switchedOff.id, REMINDER)).toEqual([]);
    await setReminder(15);
  });

  it('keeps every workspace to itself', async () => {
    const c = await pending();
    await runHandoffReminder(accountA, c.payload);
    const bMembers = (await owner.query(`SELECT count(*) FROM notifications WHERE user_id=ANY($1::uuid[]) AND type='handoff_unassigned'`,
      [[ownerB, agentB]])).rows[0].count;
    expect(Number(bMembers)).toBe(0);
    expect(await runHandoffReminder(accountB, c.payload)).toBe('stale');
    expect(await alertHandoffUnassigned({ accountId: accountB, conversationId: c.id, contactId: c.contactId, handoffAt: c.handoffAt }))
      .toBe('skipped');
    expect(Number((await owner.query(`SELECT count(*) FROM notifications WHERE account_id=$1`, [accountB])).rows[0].count)).toBe(0);
    expect(Number((await owner.query(`SELECT count(*) FROM jobs WHERE tenant_id=$1`, [accountB])).rows[0].count)).toBe(0);
    const visible = (ctx: TenantContext) => withTenant(ctx, async (tx) => Number((await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM notifications WHERE conversation_id=${c.id}::uuid AND type='handoff_unassigned'`)[0].n));
    expect(await visible({ accountId: accountB, userId: ownerB, role: 'owner' })).toBe(0);
    expect(await visible({ accountId: accountA, userId: ownerA, role: 'owner' })).toBe(2);
    // Workspace B's own handoff tells only B's members.
    const b = await chat(waB, { account: accountB, user: ownerB });
    await handoff(b.id, b.contactId, undefined, accountB);
    expect(await recipients(b.id)).toEqual(sorted([ownerB, agentB]));
  });

  it('stores no customer content, and no phone number for a contact without a name', async () => {
    const nameless = await chat(wa2, { name: null });
    await handoff(nameless.id, nameless.contactId);
    const handoffAt = await storedHandoffAt(nameless.id);
    await runHandoffReminder(accountA, { conversationId: nameless.id, handoffAt });
    const bodies = (await owner.query(`SELECT DISTINCT title, body FROM notifications WHERE conversation_id=$1`, [nameless.id])).rows;
    expect(bodies).toEqual(expect.arrayContaining([{ title: ALERT, body: null }, { title: REMINDER, body: null }]));
    for (const r of bodies) expect(r.body).toBeNull();
    const leaks = async (sql: string) => Number((await owner.query(sql, [accountA, `%${MARKER}%`, `%${nameless.phone}%`])).rows[0].count);
    expect(await leaks(`SELECT count(*) FROM notifications WHERE account_id=$1
      AND (concat_ws(' ', title, body, link) LIKE $2 OR concat_ws(' ', title, body, link) LIKE $3)`)).toBe(0);
    expect(await leaks(`SELECT count(*) FROM notification_email_queue WHERE account_id=$1
      AND (concat_ws(' ', title, body, link) LIKE $2 OR concat_ws(' ', title, body, link) LIKE $3)`)).toBe(0);
    expect(await leaks(`SELECT count(*) FROM jobs WHERE tenant_id=$1 AND (payload::text LIKE $2 OR payload::text LIKE $3)`)).toBe(0);
  });

  it('never puts the phone, username or WhatsApp id in the body when that is all the contact name holds', async () => {
    // A WhatsApp contact without a profile name is stored with name = username, phone or WA user id.
    await owner.query(`INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push)
      VALUES($1,$2,'handoff_unassigned',true,true,true)`, [accountA, adminA]);
    try {
      const byPhone = await chat(wa2, { name: null });
      await owner.query('UPDATE contacts SET name=phone WHERE id=$1', [byPhone.contactId]);
      const byUsername = await chat(wa2, { name: null });
      await owner.query('UPDATE contacts SET wa_username=$2, name=$2 WHERE id=$1', [byUsername.contactId, `shopper_${seed}`]);
      const byWaId = await chat(wa2, { name: null });
      await owner.query('UPDATE contacts SET wa_user_id=$2, name=$2 WHERE id=$1', [byWaId.contactId, `IN.${seed}`]);
      const named = await chat(wa2, { name: `Ravi ${seed}` });
      for (const c of [byPhone, byUsername, byWaId, named]) await handoff(c.id, c.contactId);
      const bodies = async (table: 'notifications' | 'notification_email_queue', id: string) => (await owner.query(
        `SELECT DISTINCT body FROM ${table} WHERE account_id=$1 AND link=$2
          AND ${table === 'notifications' ? 'type' : 'event'}='handoff_unassigned'`, [accountA, `/inbox?c=${id}`])).rows.map((r) => r.body);
      for (const c of [byPhone, byUsername, byWaId]) {
        expect(await bodies('notifications', c.id)).toEqual([null]);
        expect(await bodies('notification_email_queue', c.id)).toEqual([null]);
      }
      expect(await bodies('notifications', named.id)).toEqual([`Ravi ${seed}`]);
      expect(await bodies('notification_email_queue', named.id)).toEqual([`Ravi ${seed}`]);
    } finally {
      await owner.query(`DELETE FROM notification_preferences WHERE account_id=$1 AND user_id=$2 AND event='handoff_unassigned'`,
        [accountA, adminA]);
    }
  });

  it('widens the four notification checks, validated, and keeps the setting within 0 to 1440', async () => {
    const checks = (await owner.query(`SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname IN ('notifications_type_check','notification_preferences_event_check','notification_email_queue_event_check',
        'notification_push_queue_event_check','workspace_inbox_settings_handoff_reminder_check')`)).rows;
    expect(checks).toHaveLength(5);
    for (const check of checks) {
      expect(check.convalidated, check.conname).toBe(true);
      if (check.conname === 'workspace_inbox_settings_handoff_reminder_check') continue;
      expect(check.def).toContain("'handoff_unassigned'");
      for (const value of check.conname === 'notifications_type_check' ? OLD_TYPES : OLD_EVENTS) expect(check.def).toContain(`'${value}'`);
    }
    await owner.query('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [accountB]);
    await owner.query('INSERT INTO workspace_inbox_settings(account_id) VALUES($1)', [accountB]);
    expect((await owner.query('SELECT handoff_reminder_minutes FROM workspace_inbox_settings WHERE account_id=$1', [accountB])).rows[0])
      .toEqual({ handoff_reminder_minutes: 15 });
    for (const bad of [-1, 1441]) {
      expect(await code(owner.query('UPDATE workspace_inbox_settings SET handoff_reminder_minutes=$2 WHERE account_id=$1', [accountB, bad])))
        .toBe('23514');
    }

    const input: InboxSettingsInput = {
      timezone: 'Asia/Kolkata', working_hours: {}, away_message_enabled: false, away_message: null,
      auto_resolve_after_hours: null, sla_first_response_minutes: null,
    };
    expect((await saveInboxSettings(asAdmin, { ...input, handoff_reminder_minutes: 0 })).handoff_reminder_minutes).toBe(0);
    expect((await saveInboxSettings(asAdmin, { ...input, handoff_reminder_minutes: 45 })).handoff_reminder_minutes).toBe(45);
    expect((await saveInboxSettings(asAdmin, input)).handoff_reminder_minutes).toBe(45);
    expect(await code(saveInboxSettings({ accountId: accountA, userId: freeA, role: 'agent' }, { ...input, handoff_reminder_minutes: 5 })))
      .not.toBeNull();
    expect((await owner.query('SELECT handoff_reminder_minutes FROM workspace_inbox_settings WHERE account_id=$1', [accountA])).rows[0])
      .toEqual({ handoff_reminder_minutes: 45 });
  });
});
