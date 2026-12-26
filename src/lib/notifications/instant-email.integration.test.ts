// v1.3-a on PostgreSQL: urgent alerts emailed at once, and the digest as their fallback. SMTP is the only
// fake; the database, roles and RLS are real.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { createNotification, NOTIFICATION_EVENTS, NOTIFICATION_TYPE_BY_EVENT } from '@/lib/inbox/notify';
import { sendNotificationDigest, type DigestMessage } from './digest';
import { sendInstantAlertEmails } from './instant-email';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const MINUTE = 60_000;
const NEW_EVENTS = ['automation_summary', 'task_due'];
const CHECKS = ['notifications_type_check', 'notification_preferences_event_check', 'notification_email_queue_event_check', 'notification_push_queue_event_check'];
const ada = randomUUID(), ben = randomUUID();
const accounts: string[] = [];
let db: pg.Client;
let mails: DigestMessage[];
const send = async (message: DigestMessage) => { mails.push(message); };
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

/** A workspace where Ada (owner) gets flow_failed by email and Ben (admin) never chose. */
async function workspace(): Promise<string> {
  const id = randomUUID();
  accounts.push(id);
  await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Instant alerts',$2)", [id, ada]);
  await all("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin') ON CONFLICT DO NOTHING", [id, ada, ben]);
  await all("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'flow_failed',true,true,false)", [id, ada]);
  return id;
}
/** Quiet hours for Ada from half an hour ago until in an hour. */
async function quietNow(accountId: string) {
  const minute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  await all(`INSERT INTO member_preferences(account_id,user_id,quiet_enabled,quiet_start,quiet_end,quiet_time_zone) VALUES($1,$2,true,$3,$4,'UTC')
    ON CONFLICT (account_id,user_id) DO UPDATE SET quiet_enabled=true, quiet_start=$3, quiet_end=$4, quiet_time_zone='UTC'`,
    [accountId, ada, (minute + 1410) % 1440, (minute + 60) % 1440]);
}
const fail = (code: string) => async () => { throw Object.assign(new Error(`smtp ${ada}@example.invalid`), { code }); };
let alerts = 0;
const raise = (accountId: string, over: Partial<Parameters<typeof createNotification>[1]> = {}) =>
  withTenant({ accountId, role: 'owner' }, (tx) => createNotification(tx, {
    accountId, userIds: [ada, ben], event: 'flow_failed', title: `Flow ${++alerts} failed`, body: 'Never emailed', link: '/flows', ...over,
  }), getWorkerPrisma());
const entries = (accountId: string) =>
  all('SELECT id, user_id, instant, forced, sent_at, instant_sent_at, send_unclear_at FROM notification_email_queue WHERE account_id=$1 ORDER BY created_at', [accountId]);
const jobs = (accountId: string) => all("SELECT payload, max_attempts FROM jobs WHERE tenant_id=$1 AND type='inbox.notification_instant_email'", [accountId]);
const age = (accountId: string, minutes: number) =>
  all('UPDATE notification_email_queue SET created_at=now()-make_interval(mins => $2) WHERE account_id=$1 AND sent_at IS NULL', [accountId, minutes]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('instant alert email on PostgreSQL (v1.3-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await all('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Instant', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ada, ben]]);
    await all("INSERT INTO profiles(user_id,email,full_name,account_id,account_role) SELECT x, x::text || '@example.invalid', 'Instant', $2, 'agent' FROM unnest($1::uuid[]) x ON CONFLICT (user_id) DO UPDATE SET email=EXCLUDED.email", [[ada, ben], await workspace()]);
  });
  afterAll(async () => {
    if (db) {
      await all('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts]);
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ada, ben]]);
      await db.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => {
    mails = [];
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    vi.stubEnv('SMTP_URL', 'smtp://localhost:1');
    vi.stubEnv('AUTH_EMAIL_FROM', 'noreply@example.invalid');
    vi.stubEnv('APP_URL', 'https://app.example.invalid');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('the four checks take every event so far plus the ones later batches raise, and no other', async () => {
    const acc = await workspace();
    const insert = async (event: string, type: string) => {
      await all("INSERT INTO notifications(account_id,user_id,type,title) VALUES($1,$2,$3,'x')", [acc, ada, type]);
      await all('INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,$3,true,false,false)', [acc, ben, event]);
      await all("INSERT INTO notification_email_queue(account_id,user_id,event,title) VALUES($1,$2,$3,'x')", [acc, ada, event]);
      await all('INSERT INTO notification_push_queue(account_id,user_id,event) VALUES($1,$2,$3)', [acc, ada, event]);
    };
    for (const event of NOTIFICATION_EVENTS) await insert(event, NOTIFICATION_TYPE_BY_EVENT[event]);
    // The ones a later batch has not added to the code yet.
    for (const event of NEW_EVENTS.filter((e) => !(NOTIFICATION_EVENTS as readonly string[]).includes(e))) await insert(event, event);
    for (const type of ['conversation_assigned', 'payment_received', 'low_stock', 'payment_exception', 'instagram_account_health'])
      await all("INSERT INTO notifications(account_id,user_id,type,title) VALUES($1,$2,$3,'x')", [acc, ada, type]);
    for (const sql of [
      "INSERT INTO notifications(account_id,user_id,type,title) VALUES($1,$2,'nope','x')",
      "INSERT INTO notification_email_queue(account_id,user_id,event,title) VALUES($1,$2,'nope','x')",
      "INSERT INTO notification_push_queue(account_id,user_id,event) VALUES($1,$2,'nope')",
      "INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'nope',true,false,false)",
    ]) await expect(all(sql, [acc, ada])).rejects.toMatchObject({ code: '23514' });
    expect(await all('SELECT conname FROM pg_constraint WHERE convalidated AND conname = ANY($1)', [CHECKS])).toHaveLength(4);
  });

  it('commits the entry and its job together, as the worker and as a member, or neither', async () => {
    const acc = await workspace();
    await raise(acc);
    expect(await entries(acc)).toMatchObject([{ user_id: ada, instant: true, sent_at: null }]);
    expect(await jobs(acc)).toEqual([{ payload: {}, max_attempts: 3 }]);
    await withTenant({ accountId: acc, userId: ben, role: 'agent' }, (tx) => createNotification(tx, { accountId: acc, userIds: [ada], event: 'flow_failed', title: 'By the app role' }));
    expect(await jobs(acc)).toHaveLength(2);
    await expect(withTenant({ accountId: acc, role: 'owner' }, async (tx) => {
      await createNotification(tx, { accountId: acc, userIds: [ada], event: 'flow_failed', title: 'Rolled back' });
      throw new Error('undo');
    }, getWorkerPrisma())).rejects.toThrow('undo');
    expect(await entries(acc)).toHaveLength(2);
    expect(await jobs(acc)).toHaveLength(2);
  });

  it('two jobs at the same time send one email', async () => {
    const acc = await workspace();
    await raise(acc);
    const now = new Date();
    const results = await Promise.all([sendInstantAlertEmails(acc, { send, now }), sendInstantAlertEmails(acc, { send, now: new Date(now.getTime() + 5) })]);
    expect(results.map((r) => r.sent).sort()).toEqual([0, 1]);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: `${ada}@example.invalid`, subject: expect.stringMatching(/^Urgent alert: Flow \d+ failed$/) });
    expect(mails[0].text).not.toContain('Never emailed');
    const [entry] = await entries(acc);
    expect(entry.sent_at).not.toBeNull();
    expect(entry.instant_sent_at).toEqual(entry.sent_at);
    // Neither a later job nor the digest sends it again.
    await sendInstantAlertEmails(acc, { send });
    await sendNotificationDigest(acc, { send, now: new Date(Date.now() + 20 * MINUTE) });
    expect(mails).toHaveLength(1);
  });

  it.each(['ECONNECTION', 'ETIMEDOUT'])('releases a provably undelivered email for the next try; an unclear one (%s) is marked and never sent again', async (code) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const acc = await workspace();
    await raise(acc);
    await expect(sendInstantAlertEmails(acc, { send: fail('EAUTH') })).rejects.toThrow('deferred');
    expect(await entries(acc)).toMatchObject([{ sent_at: null, instant_sent_at: null, send_unclear_at: null }]);
    await sendInstantAlertEmails(acc, { send: fail(code) });
    const [entry] = await entries(acc);
    expect(entry.send_unclear_at).toEqual(entry.sent_at);
    expect(entry.instant_sent_at).toEqual(entry.sent_at);
    expect(entry.sent_at).not.toBeNull();
    await sendInstantAlertEmails(acc, { send });
    await sendNotificationDigest(acc, { send, now: new Date(Date.now() + 20 * MINUTE) });
    expect(mails).toEqual([]);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/example\.invalid|Flow/);
    error.mockRestore();
  });

  it('claims nothing while the mail server does not answer (fix-c)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const acc = await workspace();
    await raise(acc);
    await expect(sendInstantAlertEmails(acc, { send, check: fail('ECONNECTION') })).rejects.toThrow('deferred');
    expect(await entries(acc)).toMatchObject([{ sent_at: null, instant_sent_at: null, send_unclear_at: null }]);
    // The real transport, with nothing listening.
    await expect(sendInstantAlertEmails(acc)).rejects.toThrow('deferred');
    expect(await entries(acc)).toMatchObject([{ sent_at: null }]);
    expect(JSON.stringify(error.mock.calls)).not.toContain('example.invalid');
    error.mockRestore();
    await sendInstantAlertEmails(acc, { send });
    expect(mails).toHaveLength(1);
  });

  it.each(['at once', 'in the digest'])('an alert held by quiet hours is not emailed %s after the member turned its email off (fix-c)', async (path) => {
    const acc = await workspace();
    await quietNow(acc);
    await raise(acc);
    await sendInstantAlertEmails(acc, { send });
    expect(await entries(acc)).toMatchObject([{ instant: true, forced: false, sent_at: null }]);
    await all('UPDATE notification_preferences SET email=false WHERE account_id=$1 AND user_id=$2', [acc, ada]);
    await all('UPDATE member_preferences SET quiet_enabled=false WHERE account_id=$1 AND user_id=$2', [acc, ada]);
    if (path === 'at once') await sendInstantAlertEmails(acc, { send });
    else {
      await age(acc, 11);
      await sendNotificationDigest(acc, { send });
    }
    expect(mails).toEqual([]);
    expect(await entries(acc)).toMatchObject([{ sent_at: expect.any(Date), instant_sent_at: null, send_unclear_at: null }]);
  });

  it('a forced entry is emailed at once whatever the email choice is by then (fix-c)', async () => {
    const acc = await workspace();
    await raise(acc, { userIds: [ben], forceEmail: true });
    expect(await entries(acc)).toMatchObject([{ user_id: ben, instant: true, forced: true }]);
    await all("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'flow_failed',true,false,false)", [acc, ben]);
    await sendInstantAlertEmails(acc, { send });
    expect(mails.map((m) => m.to)).toEqual([`${ben}@example.invalid`]);
  });

  it('the digest leaves a fresh instant entry alone and takes it after ten minutes, a forced one included', async () => {
    const acc = await workspace();
    await raise(acc, { forceEmail: true });
    expect(await entries(acc)).toHaveLength(2);
    await sendNotificationDigest(acc, { send });
    expect(mails).toEqual([]);
    await age(acc, 11);
    await sendInstantAlertEmails(acc, { send });
    expect(mails).toEqual([]);
    await sendNotificationDigest(acc, { send });
    expect(mails.map((m) => m.to).sort()).toEqual([`${ada}@example.invalid`, `${ben}@example.invalid`].sort());
    expect(mails[0].subject).toBe('1 new notification in Bodhinox');
  });

  it.each([['at once', 0, sendInstantAlertEmails], ['in the digest', 11, sendNotificationDigest]] as const)(
    'masks numbers %s for a member whose role has no access to contacts', async (_name, minutes, run) => {
      const acc = await workspace();
      const [role] = await all(`INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,'Chats only','agent','{"chats":"agent","contacts":"none"}') RETURNING id`, [acc]);
      await all("UPDATE account_memberships SET role='agent', custom_role_id=$3 WHERE account_id=$1 AND user_id=$2", [acc, ben, role.id]);
      await raise(acc, { title: 'Call +919876543210', forceEmail: true });
      await age(acc, minutes);
      await run(acc, { send });
      const mailTo = (user: string) => mails.filter((m) => m.to.startsWith(user)).map((m) => `${m.subject} ${m.text}`).join();
      expect(mailTo(ada)).toContain('Call +919876543210');
      expect(mailTo(ben)).toContain('Call +91 98•••••210');
      expect(mailTo(ben)).not.toContain('9876543210');
    });

  it('sends a former member nothing, neither at once nor in the digest', async () => {
    const acc = await workspace();
    await raise(acc, { userIds: [ben], forceEmail: true });
    expect(await entries(acc)).toHaveLength(1);
    await all('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [acc, ben]);
    await sendInstantAlertEmails(acc, { send });
    await age(acc, 11);
    await sendNotificationDigest(acc, { send });
    expect(mails).toEqual([]);
  });

  it('stops at six emails an hour; the seventh goes in the digest', async () => {
    const acc = await workspace();
    const start = Date.now();
    for (let i = 0; i < 7; i++) {
      await raise(acc);
      await sendInstantAlertEmails(acc, { send, now: new Date(start + i * 1000) });
    }
    expect(mails).toHaveLength(6);
    expect((await entries(acc)).filter((e) => e.sent_at === null)).toHaveLength(1);
    await sendNotificationDigest(acc, { send, now: new Date(Date.now() + 11 * MINUTE) });
    expect(mails).toHaveLength(7);
  });

  it('quiet hours hold the entry until they end', async () => {
    const acc = await workspace();
    await quietNow(acc);
    await raise(acc);
    await sendInstantAlertEmails(acc, { send });
    expect(mails).toEqual([]);
    expect(await entries(acc)).toMatchObject([{ sent_at: null }]);
    await sendNotificationDigest(acc, { send, now: new Date(Date.now() + 90 * MINUTE) });
    expect(mails).toHaveLength(1);
  });

  it('a workspace that took the event off its list gets the ordinary digest', async () => {
    const acc = await workspace();
    await all("INSERT INTO workspace_alert_settings(account_id,instant_events) VALUES($1,ARRAY['usage_limit'])", [acc]);
    await raise(acc);
    expect(await entries(acc)).toMatchObject([{ instant: false }]);
    expect(await jobs(acc)).toEqual([]);
    await sendNotificationDigest(acc, { send });
    expect(mails).toHaveLength(1);
  });

  it('with the switch off nothing is instant and the digest works as before', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', '');
    const acc = await workspace();
    await raise(acc, { forceEmail: true });
    expect(await entries(acc)).toMatchObject([{ user_id: ada, instant: false, forced: false }]);
    expect(await jobs(acc)).toEqual([]);
    expect((await sendInstantAlertEmails(acc, { send })).status).toBe('unconfigured');
    await sendNotificationDigest(acc, { send });
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe('1 new notification in Bodhinox');
    expect(mails[0].text).toContain('email digests are on');
  });

  it('a job of one workspace never touches another', async () => {
    const a = await workspace(), b = await workspace();
    await raise(a);
    expect(await sendInstantAlertEmails(b, { send })).toMatchObject({ claimed: 0, sent: 0 });
    expect(mails).toEqual([]);
    expect(await entries(a)).toMatchObject([{ sent_at: null }]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await raise(b, { forceEmail: true });
    const before = await entries(b);
    await sendInstantAlertEmails(a, { send: fail('ECONNECTION') });
    error.mockRestore();
    expect(await entries(a)).toMatchObject([{ forced: false, send_unclear_at: expect.any(Date) }]);
    expect(await entries(b)).toEqual(before);
    const seen = await withTenant({ accountId: b, role: 'owner' }, (tx) => tx.$queryRaw<{ account_id: string; forced: boolean; send_unclear_at: Date | null }[]>`
      SELECT account_id::text AS account_id, forced, send_unclear_at FROM notification_email_queue`, getWorkerPrisma());
    expect(seen).toEqual(before.map(() => ({ account_id: b, forced: true, send_unclear_at: null })));
    const job = await withTenant({ accountId: b, userId: ada, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM jobs WHERE tenant_id=${a}::uuid`);
    expect(job).toEqual([]);
  });
});
