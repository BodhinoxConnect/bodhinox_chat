// The phone app's alerts on PostgreSQL: who gets one, what it says, and that nothing is sent twice or lost. Firebase is
// a stand-in; nothing here reaches the real one.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashToken } from '@/lib/auth/csrf';
import { standingRole, type CustomBaseRole, type CustomRole } from '@/lib/auth/custom-roles';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { createNotification, type NotificationEvent } from '@/lib/inbox/notify';
import { claimJob } from '@/lib/jobs/queue';
import { encrypt } from '@/lib/whatsapp/encryption';
import { listPhones, registerPhone, type PhoneMember } from './phone-devices';
import { PHONE_PUSH_JOB, phonePushPause, scheduleNotificationPushes, sendNotificationPushes, sendPhonePushes } from './push-delivery';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), admin = randomUUID(), agent = randomUUID(), other = randomUUID();
const EVENTS: NotificationEvent[] = ['assigned_message', 'mention', 'sla_breach', 'template_rejected', 'missed_call'];
const seed = String(Date.now()).slice(-8);
let counter = 0;
let db: pg.Client;
const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;

type Sent = { token: string; data: Record<string, string> };
/** Firebase's stand-in: what each phone got, and what it answers for a token (nothing said: taken). */
function firebase(answer: (token: string) => Response | Promise<Response> | undefined = () => undefined) {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    if (url.startsWith('https://oauth2.')) return Response.json({ access_token: 'access', expires_in: 3600 });
    const { message } = JSON.parse(init.body as string);
    sent.push({ token: message.token, data: message.data });
    return await answer(message.token) ?? new Response('{}');
  };
  return { sent, fetch };
}
const refusal = (status: number, errorCode: string) => Response.json({ error: { status: 'X', message: 'secret words', details: [{ errorCode }] } }, { status });

/** A signed-in phone; its token. */
async function phone(user = agent, account = A, name = `token-${randomUUID()}`, age = 0) {
  const session = randomUUID();
  await q("INSERT INTO auth_sessions(id,user_id,account_id,csrf_hash,expires_at) VALUES($1,$2,$3,$4,now() + interval '1 day')", [session, user, account, `csrf-${session}`]);
  await q(`INSERT INTO push_devices(account_id,user_id,session_id,platform,token_enc,token_hash,last_seen_at)
    VALUES($1,$2,$3,'android',$4,$5,now() - $6 * interval '1 minute')`, [account, user, session, encrypt(name), hashToken(name), age]);
  return { token: name, session };
}
const row = async (token: string) => (await q('SELECT id, last_error_code, failed_at FROM push_devices WHERE token_hash=$1', [hashToken(token)]))[0];

async function chat(name: string | null = 'Asha', text = 'Hello', number: string | null = null, account = A) {
  const [contact] = await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [account, admin, `9198${seed}${counter++}`, name]);
  const [{ id }] = await q('INSERT INTO conversations(account_id,user_id,contact_id,assigned_agent_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [account, admin, contact.id, account === A ? agent : null, number]);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text',$3)", [account, id, text]);
  return id as string;
}
async function alert(conversationId: string | null, event: NotificationEvent = 'assigned_message', users = [agent], account = A) {
  await withTenant({ accountId: account, role: 'owner' }, (tx) => createNotification(tx,
    { accountId: account, userIds: users, event, title: 'x', conversationId, dedupeKey: randomUUID() }), getWorkerPrisma());
}
type PhoneJob = { payload: Record<string, unknown>; run_at: Date; max_attempts: number; lane_key: string };
const jobs = (account = A): Promise<PhoneJob[]> => q('SELECT payload, run_at, max_attempts, lane_key FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY created_at, id', [account, PHONE_PUSH_JOB]);
/** The browsers' job, then the phones' job it queued. */
async function deliver(fetch: ReturnType<typeof firebase>['fetch'], account = A) {
  await sendNotificationPushes(account);
  const queued = await jobs(account);
  await q('DELETE FROM jobs WHERE tenant_id=$1', [account]);
  for (const job of queued) await sendPhonePushes(account, job.payload, { fetch });
  return queued;
}
const preview = async (on: boolean) => q(`INSERT INTO member_preferences(account_id,user_id,push_preview) VALUES($1,$2,$3)
  ON CONFLICT (account_id,user_id) DO UPDATE SET push_preview=EXCLUDED.push_preview`, [A, agent, on]);
/** Quiet hours from an hour ago until two hours from now. */
const quiet = async (mentions = false) => {
  const minute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  await q(`INSERT INTO member_preferences(account_id,user_id,quiet_enabled,quiet_start,quiet_end,quiet_time_zone,quiet_allow_mentions)
    VALUES($1,$2,true,$3,$4,'UTC',$5)`, [A, agent, (minute + 1380) % 1440, (minute + 120) % 1440, mentions]);
};
const claimed = async () => (await q('SELECT count(*)::int AS n FROM notification_push_queue WHERE account_id=$1 AND phone_claimed_at IS NOT NULL', [A]))[0].n;
/** Alerts for the phones, queued and not yet sent: the job's payload. */
async function queued() {
  await sendNotificationPushes(A);
  const [job] = await jobs();
  await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
  return job.payload;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('phone alerts on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) SELECT x, x::text || '@example.invalid', 'Phone test', 'test-only-hash', now() FROM unnest($1::uuid[]) x", [[admin, agent, other]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Phones A',$3),($2,'Phones B',$3)", [A, B, admin]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner'),($1,$4,'agent'),($2,$4,'agent'),($1,$5,'agent')", [A, B, admin, agent, other]);
    vi.stubEnv('FIREBASE_PROJECT_ID', 'demo-project');
    vi.stubEnv('FIREBASE_CLIENT_EMAIL', 'push@example.invalid');
    vi.stubEnv('FIREBASE_PRIVATE_KEY', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    // No browser push: phones work without the VAPID keys.
    for (const name of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) vi.stubEnv(name, '');
  });
  beforeEach(async () => {
    vi.stubEnv('PHONE_PUSH_SEND_ENABLED', 'true');
    vi.stubEnv('PUSH_PREVIEW_ENABLED', 'true');
    Object.assign(phonePushPause, { until: 0, silent: 0 });
    for (const table of ['notification_push_queue', 'notification_preferences', 'member_preferences', 'workspace_inbox_settings', 'member_channel_scopes', 'push_devices', 'auth_sessions'])
      await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[A, B]]);
    await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
    await q('INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) SELECT m.account_id,m.user_id,e,true,false,true FROM account_memberships m, unnest($2::text[]) e WHERE m.account_id = ANY($1::uuid[])',
      [[A, B], EVENTS]);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[admin, agent, other]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('sends each phone what the app reads, and names no customer unless member and workspace say so', async () => {
    const { token } = await phone();
    const id = await chat();
    const plain = { account_id: A, conversation_id: id };
    const once = async (event: NotificationEvent) => {
      await alert(id, event);
      const { sent, fetch } = firebase();
      await deliver(fetch);
      expect(sent.map((s) => s.token)).toEqual([token]);
      return sent[0].data;
    };
    expect(await once('assigned_message')).toEqual({ type: 'message', ...plain });
    expect(await once('mention')).toEqual({ type: 'mention', ...plain });
    expect(await once('sla_breach')).toEqual({ type: 'waiting', ...plain });
    await preview(true);
    expect(await once('assigned_message')).toEqual({ type: 'message', ...plain, title: 'Asha', body: 'Hello' });
    vi.stubEnv('PUSH_PREVIEW_ENABLED', '');
    expect(await once('assigned_message')).toEqual({ type: 'message', ...plain });
    vi.stubEnv('PUSH_PREVIEW_ENABLED', 'true');
    await q('INSERT INTO workspace_inbox_settings(account_id,push_preview_forbidden) VALUES($1,true)', [A]);
    expect(await once('assigned_message')).toEqual({ type: 'message', ...plain });
  });

  it('keeps an alert the app has no words for off the phones: an assignment, a hot lead', async () => {
    await phone();
    const id = await chat();
    for (const event of ['conversation_assigned', 'hot_lead'] as const) {
      await alert(id, event);
      const { sent, fetch } = firebase();
      await deliver(fetch);
      expect(sent).toEqual([]);
    }
    expect(await jobs()).toEqual([]);
  });

  it('shows no words of a message hidden from the team', async () => {
    await phone();
    await preview(true);
    const id = await chat('Asha', 'private words');
    await q('UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE conversation_id=$1', [id, admin]);
    const body = async () => {
      await alert(id);
      const { sent, fetch } = firebase();
      await deliver(fetch);
      return sent.map((s) => s.data.body);
    };
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    expect(await body()).toEqual(['New message']);
    // Off: such a message is shown again everywhere.
    vi.stubEnv('HIDE_MESSAGE_ENABLED', '');
    expect(await body()).toEqual(['private words']);
  });

  it('hides numbers from a member who may not see them', async () => {
    await phone();
    await preview(true);
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, agent]);
    await alert(await chat(null, 'Call +919876543210'));
    const { sent, fetch } = firebase();
    await deliver(fetch);
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [A, agent]);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0].data)).not.toMatch(/9876543210|9198\d{6}/);
  });

  it('leaves out what the app has no words or no chat for', async () => {
    await phone();
    await alert(null, 'template_rejected');
    await alert(await chat(), 'missed_call');
    const { sent, fetch } = firebase();
    expect(await deliver(fetch)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('does nothing at all while the switch is off or a key is missing', async () => {
    await phone();
    await alert(await chat());
    for (const [name, value] of [['PHONE_PUSH_SEND_ENABLED', ''], ['FIREBASE_PROJECT_ID', '']]) {
      const before = process.env[name];
      vi.stubEnv(name, value);
      const { sent, fetch } = firebase();
      const queries = vi.spyOn(getWorkerPrisma(), '$queryRaw');
      expect(await scheduleNotificationPushes(Date.now(), true)).toBe(0);
      expect(await sendNotificationPushes(A)).toMatchObject({ status: 'unconfigured' });
      const [{ id }] = await q('SELECT id FROM notification_push_queue WHERE account_id=$1', [A]);
      expect(await sendPhonePushes(A, { entries: [id] }, { fetch })).toEqual({ sent: 0 });
      expect(queries).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([]);
      expect(sent).toEqual([]);
      vi.stubEnv(name, before ?? '');
    }
  });

  it('queues nothing extra for a workspace without a phone', async () => {
    await alert(await chat());
    await sendNotificationPushes(A);
    expect(await jobs()).toEqual([]);
  });

  it('sends only to phones that are on and whose sign-in is live, complete and in this workspace', async () => {
    const good = await phone();
    const session = (sql: string) => async (p: Awaited<ReturnType<typeof phone>>) => { await q(`UPDATE auth_sessions SET ${sql} WHERE id=$1`, [p.session]); };
    const bad: [string, (p: Awaited<ReturnType<typeof phone>>) => Promise<unknown>][] = [
      ['expired', session("expires_at = now() - interval '1 minute'")],
      ['only for setting up two-step', session('enrollment_only = true')],
      ['moved to another workspace', session(`account_id = '${B}'`)],
      ['turned off', (p) => q('UPDATE push_devices SET enabled=false WHERE session_id=$1', [p.session])],
      // The trigger of S3 already removes such a phone; the function must not count on it.
      ['signed out', async (p) => {
        await q('ALTER TABLE auth_sessions DISABLE TRIGGER push_devices_session_ended');
        await session('revoked_at = now()')(p);
        await q('ALTER TABLE auth_sessions ENABLE TRIGGER push_devices_session_ended');
      }],
    ];
    for (const [, spoil] of bad) await spoil(await phone());
    const got = async () => {
      await alert(await chat());
      const { sent, fetch } = firebase();
      await deliver(fetch);
      return sent.map((s) => s.token);
    };
    expect(await q('SELECT count(*)::int AS n FROM push_devices WHERE account_id=$1', [A])).toEqual([{ n: bad.length + 1 }]);
    expect(await got()).toEqual([good.token]);

    // The member: two-step login on but this sign-in without its second step, address not confirmed, disabled.
    await q("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,'totp','x',now())", [agent]);
    expect(await got()).toEqual([]);
    await q('UPDATE auth_sessions SET mfa_verified_at=now() WHERE id=$1', [good.session]);
    expect(await got()).toEqual([good.token]);
    await q('DELETE FROM auth_mfa_factors WHERE user_id=$1', [agent]);
    for (const [off, on] of [['email_verified_at=NULL', 'email_verified_at=now()'], ['disabled_at=now()', 'disabled_at=NULL']]) {
      await q(`UPDATE auth_users SET ${off} WHERE id=$1`, [agent]);
      expect(await got()).toEqual([]);
      await q(`UPDATE auth_users SET ${on} WHERE id=$1`, [agent]);
    }
    expect(await got()).toEqual([good.token]);
  });

  it('keeps the live check from the app role, and lets the worker change only the failure of a phone', async () => {
    const { token } = await phone();
    await expect(withTenant({ accountId: A, userId: agent, role: 'agent' }, (tx) => tx.$queryRaw`SELECT crm_push_live_phones(${agent}::uuid)`, getPrisma())).rejects.toThrow(/permission denied/);
    const worker = (account: string, sql: 'enabled' | 'error') => withTenant({ accountId: account }, (tx) => sql === 'enabled'
      ? tx.$executeRaw`UPDATE push_devices SET enabled=false` : tx.$executeRaw`UPDATE push_devices SET last_error_code='X'`, getWorkerPrisma());
    await expect(worker(A, 'enabled')).rejects.toThrow(/permission denied/);
    expect(await worker(B, 'error')).toBe(0);
    expect((await row(token)).last_error_code).toBeNull();
    // Another workspace's phones are not live here.
    expect(await withTenant({ accountId: B }, (tx) => tx.$queryRaw`SELECT * FROM crm_push_live_phones(${agent}::uuid)`, getWorkerPrisma())).toEqual([]);
  });

  it('never tells a member about a chat they cannot open, a workspace they left, or another workspace', async () => {
    const mine = await phone(), colleague = await phone(other), inB = await phone(agent, B);
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
    const open = await chat(), taken = await chat();
    await alert(open, 'mention', [agent, other]);
    await alert(taken);
    let entries = await queued();
    // Between the queue and the sending the second chat goes to the colleague.
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [taken, other]);
    const first = firebase();
    await sendPhonePushes(A, entries, { fetch: first.fetch });
    expect(first.sent.map((s) => [s.token, s.data.conversation_id])).toEqual([[mine.token, open]]);

    // No access to any number: nothing, not even without a name.
    await alert(open);
    entries = await queued();
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, agent]);
    const second = firebase();
    await sendPhonePushes(A, entries, { fetch: second.fetch });
    expect(second.sent).toEqual([]);

    // The colleague leaves the workspace: their phone goes with them.
    await alert(taken, 'assigned_message', [other]);
    entries = await queued();
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A, other]);
    const third = firebase();
    await sendPhonePushes(A, entries, { fetch: third.fetch });
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, other]);
    expect(third.sent).toEqual([]);
    expect(await row(colleague.token)).toBeUndefined();

    // Workspace A's entries named in a job of workspace B reach nobody.
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [A]);
    await alert(open);
    const fourth = firebase();
    await sendPhonePushes(B, await queued(), { fetch: fourth.fetch });
    expect(fourth.sent).toEqual([]);
    expect(await row(inB.token)).toBeDefined();
  });

  it('goes by the chats level of a custom role, as it is when the alert is sent', async () => {
    await phone();
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
    const mine = await chat(), colleagues = await chat();
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [colleagues, other]);
    // As custom-role-store.ts stores it.
    const give = async (baseRole: CustomBaseRole, access: CustomRole['access']) => {
      const [role] = await q('INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,$2,$3,$4) RETURNING id', [A, randomUUID().slice(0, 8), baseRole, JSON.stringify(access)]);
      await q('UPDATE account_memberships SET role=$3,custom_role_id=$4 WHERE account_id=$1 AND user_id=$2', [A, agent, standingRole({ baseRole, access }), role.id]);
    };
    /** The chats the phone hears of, with the role changed between the queue and the sending. */
    const heard = async (change: () => Promise<unknown>) => {
      await alert(mine);
      await alert(colleagues);
      const entries = await queued();
      await change();
      const { sent, fetch } = firebase();
      await sendPhonePushes(A, entries, { fetch });
      return sent.map((s) => s.data.conversation_id).sort();
    };
    try {
      expect(await heard(async () => {})).toEqual([mine]);
      expect(await heard(() => give('admin', { chats: 'admin', reports: 'none' }))).toEqual([mine, colleagues].sort());
      // Manage somewhere else does not open more chats.
      expect(await heard(() => give('admin', { chats: 'agent', reports: 'admin' }))).toEqual([mine]);
      expect(await heard(() => give('agent', { chats: 'none' }))).toEqual([]);
    } finally {
      await q("UPDATE account_memberships SET role='agent',custom_role_id=NULL WHERE account_id=$1 AND user_id=$2", [A, agent]);
      await q('DELETE FROM account_roles WHERE account_id=$1', [A]);
    }
    expect(await heard(async () => {})).toEqual([mine]);
  });

  it('asks again when it sends: read, switched off, quiet hours', async () => {
    const { token } = await phone();
    const id = await chat();
    const after = async (change: () => Promise<unknown>) => {
      await alert(id);
      const entries = await queued();
      await change();
      const { sent, fetch } = firebase();
      await sendPhonePushes(A, entries, { fetch });
      return sent.map((s) => s.token);
    };
    expect(await after(async () => undefined)).toEqual([token]);
    expect(await after(() => q('UPDATE notifications SET read_at=now() WHERE account_id=$1', [A]))).toEqual([]);
    expect(await after(() => q("UPDATE notification_preferences SET push=false WHERE account_id=$1 AND event='assigned_message'", [A]))).toEqual([]);
    await q('UPDATE notification_preferences SET push=true WHERE account_id=$1', [A]);
    // Quiet hours that began meanwhile hold it, and it comes when they end.
    expect(await after(() => quiet())).toEqual([]);
    const [held] = await jobs();
    expect(held.run_at.getTime() - Date.now()).toBeGreaterThan(110 * 60_000);
    const { sent, fetch } = firebase();
    await sendPhonePushes(A, held.payload, { fetch, now: held.run_at });
    expect(sent.map((s) => s.token)).toEqual([token]);
  });

  it('holds alerts in quiet hours, except a mention when the member lets it through', async () => {
    await phone();
    await quiet(true);
    const id = await chat();
    await alert(id);
    await alert(id, 'mention');
    const { sent, fetch } = firebase();
    await deliver(fetch);
    expect(sent.map((s) => s.data.type)).toEqual(['mention']);
  });

  it('sends nothing twice when a job runs again, also at the same moment', async () => {
    await phone();
    await alert(await chat());
    const entries = await queued();
    const { sent, fetch } = firebase();
    await Promise.all([sendPhonePushes(A, entries, { fetch }), sendPhonePushes(A, entries, { fetch })]);
    await sendPhonePushes(A, entries, { fetch });
    expect(sent).toHaveLength(1);
  });

  it('claims before it sends, and queues one job in one lane with one retry', async () => {
    await phone();
    await alert(await chat());
    let before = 0;
    const { fetch } = firebase(async () => { before = await claimed(); return new Response('{}'); });
    const [job] = await deliver(fetch);
    expect(before).toBe(1);
    expect(job).toMatchObject({ max_attempts: 2, lane_key: 'phone-push' });
    expect(Object.keys(job.payload).sort()).toEqual(['again', 'entries']);
  });

  it('runs one phone job at a time over all workspaces', async () => {
    await phone();
    await phone(agent, B);
    await alert(await chat());
    await alert(await chat('Ben', 'Hi', null, B), 'mention', [agent], B);
    await sendNotificationPushes(A);
    await sendNotificationPushes(B);
    await q("UPDATE jobs SET run_at='2000-01-01' WHERE tenant_id=ANY($1::uuid[])", [[A, B]]);
    expect((await claimJob('bulk'))?.type).toBe(PHONE_PUSH_JOB);
    expect((await claimJob('bulk'))?.type).not.toBe(PHONE_PUSH_JOB);
  });

  it('sends to the ten phones seen last, however many a member holds', async () => {
    const phones = [];
    for (let i = 0; i < 12; i++) phones.push(await phone(agent, A, undefined, i));
    await alert(await chat());
    const { sent, fetch } = firebase();
    await deliver(fetch);
    expect(sent.map((s) => s.token).sort()).toEqual(phones.slice(0, 10).map((p) => p.token).sort());
  });

  it('sends one alert per chat and at most five, the most pressing last', async () => {
    await phone();
    const called = await chat('Called');
    await alert(called, 'mention');
    await alert(called);
    for (let i = 0; i < 6; i++) await alert(await chat());
    const { sent, fetch } = firebase();
    await deliver(fetch);
    expect(sent.map((s) => s.data.type)).toEqual(['message', 'message', 'message', 'message', 'mention']);
    expect(sent.at(-1)!.data.conversation_id).toBe(called);
    expect(new Set(sent.map((s) => s.data.conversation_id)).size).toBe(5);
  });

  it('stops at a dead token but keeps the phone listed, until it registers again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = await phone();
    const member: PhoneMember = { accountId: A, userId: agent, role: 'agent', sessionId: first.session };
    const register = (token: string) => registerPhone(member, { platform: 'android', token, deviceName: null, appVersion: null });
    const listed = await listPhones(member);
    const attempt = async (answer?: Parameters<typeof firebase>[0]) => {
      await alert(await chat());
      const { sent, fetch } = firebase(answer);
      const queuedJobs = await deliver(fetch);
      return { sent: sent.map((s) => s.token), jobs: queuedJobs.length };
    };
    const renewed = `token-${randomUUID()}`;
    // The same token again, then a new one.
    for (const [dead, next] of [[first.token, first.token], [first.token, renewed]]) {
      expect((await attempt(() => refusal(404, 'UNREGISTERED'))).sent).toEqual([dead]);
      expect(await row(dead)).toMatchObject({ last_error_code: 'UNREGISTERED', failed_at: expect.any(Date) });
      expect(await attempt()).toEqual({ sent: [], jobs: 0 });
      expect((await listPhones(member)).map((p) => ({ ...p, last_seen_at: '' }))).toEqual(listed.map((p) => ({ ...p, last_seen_at: '' })));
      await register(next);
      expect(await row(next)).toMatchObject({ last_error_code: null, failed_at: null });
      expect(await attempt()).toEqual({ sent: [next], jobs: 1 });
    }

    // A dead one beside a live one is passed over, not only left without a job.
    const other = await phone();
    expect((await attempt((token) => (token === renewed ? refusal(404, 'UNREGISTERED') : undefined))).sent).toHaveLength(2);
    expect((await attempt()).sent).toEqual([other.token]);
  });

  it('notes a failure on the phone it belongs to, and still reaches the rest', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dead = await phone(), refused = await phone(), silent = await phone(), broken = await phone(), good = await phone();
    await q("UPDATE push_devices SET token_enc='not encrypted' WHERE token_hash=$1", [hashToken(broken.token)]);
    await alert(await chat());
    const { sent, fetch } = firebase((token) => {
      if (token === dead.token) return refusal(404, 'UNREGISTERED');
      if (token === refused.token) return refusal(403, 'SENDER_ID_MISMATCH');
      if (token === silent.token) throw new Error(`timed out: ${token}`);
    });
    await deliver(fetch);
    expect(sent.map((s) => s.token)).toContain(good.token);
    expect(await row(good.token)).toMatchObject({ last_error_code: null, failed_at: null });
    for (const [p, code] of [[dead, 'UNREGISTERED'], [refused, 'SENDER_ID_MISMATCH'], [silent, 'NO_ANSWER'], [broken, 'TOKEN_UNREADABLE']] as const)
      expect(await row(p.token)).toMatchObject({ last_error_code: code, failed_at: expect.any(Date) });
    const text = JSON.stringify(logged.mock.calls);
    expect(text).toContain('SENDER_ID_MISMATCH');
    for (const secret of [dead, refused, silent, broken, good].map((p) => p.token).concat('secret words', 'Asha', 'Hello')) expect(text).not.toContain(secret);
  });

  it('leaves a phone alone whose token was renewed while Firebase was being asked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const old = await phone(), replaced = await phone(), renewed = `token-${randomUUID()}`, inPlace = `token-${randomUUID()}`;
    await alert(await chat());
    const { fetch } = firebase(async (token) => {
      // As the app's registration does it (a new row for the same sign-in), and should a row ever be renewed in place.
      if (token === old.token) {
        await q('DELETE FROM push_devices WHERE session_id=$1', [old.session]);
        await q("INSERT INTO push_devices(account_id,user_id,session_id,platform,token_enc,token_hash) VALUES($1,$2,$3,'android',$4,$5)",
          [A, agent, old.session, encrypt(renewed), hashToken(renewed)]);
      } else await q('UPDATE push_devices SET token_enc=$2, token_hash=$3 WHERE session_id=$1', [replaced.session, encrypt(inPlace), hashToken(inPlace)]);
      return refusal(404, 'UNREGISTERED');
    });
    await deliver(fetch);
    for (const token of [renewed, inPlace]) expect(await row(token)).toMatchObject({ last_error_code: null, failed_at: null });
  });

  it('goes on with the other members when one fails, and the retry reaches only that one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const mine = await phone(), colleague = await phone(other);
    await alert(await chat(), 'mention', [agent, other]);
    const entries = await queued();
    const run = getWorkerPrisma().$transaction.bind(getWorkerPrisma());
    let calls = 0;
    // The first member's first step: the list of members is read before it.
    vi.spyOn(getWorkerPrisma(), '$transaction').mockImplementation(((...args: Parameters<typeof run>) => ++calls === 2
      ? Promise.reject(new Error('database busy')) : run(...args)) as typeof run);
    const { sent, fetch } = firebase();
    await expect(sendPhonePushes(A, entries, { fetch })).rejects.toThrow('1 members not prepared');
    expect(sent).toHaveLength(1);
    await sendPhonePushes(A, entries, { fetch });
    expect(sent.map((s) => s.token).sort()).toEqual([mine.token, colleague.token].sort());
  });

  it('leaves Firebase alone while it does not answer, claims nothing then, and comes back once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (let i = 0; i < 3; i++) await phone();
    await alert(await chat());
    const down = firebase(() => { throw new Error('no answer'); });
    await deliver(down.fetch);
    expect(down.sent).toHaveLength(3);
    expect(phonePushPause.until).toBeGreaterThan(Date.now() + 50_000);

    await alert(await chat());
    const entries = await queued();
    const up = firebase();
    await sendPhonePushes(A, entries, { fetch: up.fetch });
    expect(up.sent).toEqual([]);
    expect(await claimed()).toBe(1);
    const [later] = await jobs();
    expect(later).toMatchObject({ payload: { ...entries, again: true } });
    expect(later.run_at.getTime()).toBe(phonePushPause.until);
    // Still down: given up, no third job.
    await sendPhonePushes(A, later.payload, { fetch: up.fetch });
    expect(await jobs()).toHaveLength(1);
    phonePushPause.until = 0;
    await sendPhonePushes(A, later.payload, { fetch: up.fetch });
    expect(up.sent).toHaveLength(3);
  });

  it('pauses for server errors and a refused sign-in too, before they use up the alerts of others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const [answer, pauses] of [
      [() => refusal(500, 'INTERNAL'), true], [() => new Response('<html>', { status: 502 }), true], [() => new Response('<html>', { status: 503, headers: { 'retry-after': '60' } }), true],
      [() => new Response('', { status: 401 }), true], [() => refusal(401, 'THIRD_PARTY_AUTH_ERROR'), false],
    ] as const) {
      Object.assign(phonePushPause, { until: 0, silent: 0 });
      await q('DELETE FROM push_devices WHERE account_id=$1', [A]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      for (const user of [agent, other]) for (let i = 0; i < 3; i++) await phone(user);
      await alert(await chat(), 'mention', [agent, other]);
      const { sent, fetch } = firebase(answer);
      await sendPhonePushes(A, await queued(), { fetch });
      expect(sent).toHaveLength(pauses ? 3 : 6);
      expect((await jobs()).map((job) => job.payload.again)).toEqual(pauses ? [true] : []);
    }
  });

  it('counts only what Firebase did: a send left out for lack of time changes nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (let i = 0; i < 3; i++) await phone();
    for (let i = 0; i < 2; i++) await alert(await chat());
    const entries = await queued();
    const real = Date.now;
    let late = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + late);
    const { sent, fetch } = firebase(() => { late += 5_000; throw new Error('no answer'); });
    await sendPhonePushes(A, entries, { fetch });
    expect(sent).toHaveLength(3);
    expect(phonePushPause.until).toBeGreaterThan(real());
  });

  it('visits only members with a phone', async () => {
    await phone();
    const off = await phone(other);
    await q('UPDATE push_devices SET enabled=false WHERE session_id=$1', [off.session]);
    await alert(await chat(), 'mention', [agent, other]);
    const entries = await queued();
    const steps = vi.spyOn(getWorkerPrisma(), '$transaction');
    const { sent, fetch } = firebase();
    await sendPhonePushes(A, entries, { fetch });
    expect(sent).toHaveLength(1);
    // The list of members, then for the one member: what is due, the chats, the claim.
    expect(steps).toHaveBeenCalledTimes(4);
  });

  it('hands the rest to a next job when its time is up', async () => {
    await phone();
    await phone(other);
    await alert(await chat(), 'mention', [agent, other]);
    const entries = await queued();
    const real = Date.now, start = real();
    let late = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + late);
    const { sent, fetch } = firebase(() => { late = 16_000; return undefined; });
    await sendPhonePushes(A, entries, { fetch, now: new Date(start) });
    expect(sent).toHaveLength(1);
    const [rest] = await jobs();
    expect(rest.payload).toEqual(entries);
    late = 0;
    await sendPhonePushes(A, rest.payload, { fetch });
    expect(new Set(sent.map((s) => s.token)).size).toBe(2);
  });
});
