// v1.1-e on PostgreSQL: the warning before Meta's 14-day phone-app disconnect.
// The silent period starts at the newest echo or address-book change (or the
// connection); owners and admins get one alert at day 10, 12 and 13 and one email
// at day 12 and 13. Other numbers, other workspaces and the switch off change
// nothing. SMTP is the only fake; the database is real.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';

const mail = vi.hoisted(() => ({ sendMail: vi.fn<(message: { to: string[]; subject: string; text: string }) => Promise<unknown>>(async () => ({})) }));
vi.mock('@/lib/auth/email', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth/email')>()),
  authEmailTransport: () => ({ sendMail: mail.sendMail, close: () => {} }),
}));

import { listNumbers } from './numbers';
import { processWebhook } from './process-webhook';
import { runPhoneAppInactivity, schedulePhoneAppInactivity, sendPhoneAppInactivityEmail } from './phone-app-inactivity';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const seed = String(Date.now()).slice(-8);
const businessDisplay = `1555${seed.slice(-7)}`;
const users = Array.from({ length: 5 }, () => randomUUID());
const [ownerA, adminA, agentA, ownerB, ownerC] = users;
const accounts: string[] = [];
let serial = 0;
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const all = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows;
/** Meta's timestamps are whole seconds. */
const ago = (ms: number) => new Date(Math.floor((Date.now() - ms) / 1000) * 1000);
const after = (at: Date, days: number) => new Date(at.getTime() + days * DAY);
const unix = (at: Date) => String(at.getTime() / 1000);

/** A workspace with an owner and, for the first user, an admin and an agent. */
async function workspace(owner = ownerA): Promise<string> {
  const id = randomUUID();
  accounts.push(id);
  await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Phone silence',$2)", [id, owner]);
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
  if (owner === ownerA) await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent')", [id, adminA, agentA]);
  return id;
}

interface NumberOptions { coexistence?: boolean; seen?: Date | null; status?: string; event?: [string, Date] }
async function number(accountId: string, { coexistence = true, seen = null, status = 'connected', event }: NumberOptions = {}) {
  const phoneNumberId = `71${seed}${++serial}`;
  const connected = ago(60 * DAY);
  const [row] = await all(
    `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at,coexistence_onboarded_at,
       phone_app_last_seen_at,display_name,meta_account_event,meta_account_event_at)
     VALUES($1,(SELECT owner_user_id FROM accounts WHERE id=$1),$2,$3,$4,$5,$6,$7,$8,$9,'Front desk',$10,$11) RETURNING id`,
    [accountId, phoneNumberId, `72${seed}${serial}`, encrypt('test-only-token'), encrypt('test-only-verify'), status, connected,
      coexistence ? connected : null, seen, event?.[0] ?? null, event?.[1] ?? null]);
  return { id: row.id as string, phoneNumberId };
}

const alerts = (accountId: string) =>
  all("SELECT user_id, title, body, link, dedupe_key FROM notifications WHERE account_id=$1 AND type='whatsapp_number_health' ORDER BY created_at", [accountId]);
const stages = async (accountId: string, userId = ownerA) =>
  (await alerts(accountId)).filter((n) => n.user_id === userId).map((n) => Number(n.dedupe_key.split(':').pop())).sort();
const emailJobs = (accountId: string) =>
  all("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='whatsapp.phone_app_email' ORDER BY payload->>'stage'", [accountId]);
const checks = (accountId: string) => all("SELECT id FROM jobs WHERE tenant_id=$1 AND type='whatsapp.phone_app_inactivity'", [accountId]);
const lastSeen = async (id: string) => ((await all('SELECT phone_app_last_seen_at AS t FROM whatsapp_config WHERE id=$1', [id]))[0].t as Date | null)?.getTime() ?? null;
const intents = (accountId: string) => all('SELECT status FROM outbound_intents WHERE account_id=$1 ORDER BY idempotency_key', [accountId]);

type Body = Parameters<typeof processWebhook>[0];
const deliver = (phoneNumberId: string, field: string, value: Record<string, unknown>) => processWebhook({
  entry: [{ id: 'waba', changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { display_phone_number: businessDisplay, phone_number_id: phoneNumberId }, ...value } }] }],
} as unknown as Body);
const echo = (at: Date, over: Record<string, unknown> = {}) => ({
  message_echoes: [{ from: businessDisplay, to: `9195${seed}`, id: `wamid.pi${seed}${++serial}`, timestamp: unix(at), type: 'text', text: { body: 'From the phone' }, ...over }],
});
const contactChange = (metadata: Record<string, unknown>, action = 'add') =>
  ({ state_sync: [{ type: 'contact', contact: { full_name: 'Asha', phone_number: `9194${seed}` }, action, metadata }] });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('phone-app inactivity warning on PostgreSQL (v1.1-e)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await all('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Phone silence', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO profiles(user_id,email,full_name,account_id,account_role) SELECT x, x::text || '@example.invalid', 'Phone silence', $2, 'agent' FROM unnest($1::uuid[]) x ON CONFLICT (user_id) DO UPDATE SET email=EXCLUDED.email", [users, await workspace(ownerC)]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => {
    mail.sendMail.mockReset().mockResolvedValue({});
    vi.stubEnv('PHONE_APP_INACTIVITY_ALERTS_ENABLED', 'true');
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', '');
    vi.stubEnv('WHATSAPP_COEXISTENCE_ENABLED', 'true');
    vi.stubEnv('SMTP_URL', 'smtp://localhost:1');
    vi.stubEnv('AUTH_EMAIL_FROM', 'noreply@example.invalid');
    vi.stubEnv('APP_URL', 'https://app.example.invalid');
  });

  it('alerts each owner and admin once at day 10, 12 and 13, with an email job at 12 and 13 only', async () => {
    const acc = await workspace();
    const seen = ago(20 * DAY);
    const n = await number(acc, { seen });
    expect(await runPhoneAppInactivity(acc, new Date(after(seen, 10).getTime() - 1000))).toEqual({ alerted: 0 });
    expect(await alerts(acc)).toEqual([]);

    expect(await runPhoneAppInactivity(acc, after(seen, 10))).toEqual({ alerted: 2 });
    expect(await runPhoneAppInactivity(acc, after(seen, 11.5))).toEqual({ alerted: 0 });
    const first = await alerts(acc);
    expect(first.map((a) => a.user_id).sort()).toEqual([ownerA, adminA].sort());
    expect(first[0]).toMatchObject({ link: '/settings?tab=whatsapp', title: expect.stringContaining('Front desk') });
    expect(first[0].body).not.toContain(n.phoneNumberId);
    expect(await emailJobs(acc)).toEqual([]);

    expect(await runPhoneAppInactivity(acc, after(seen, 12))).toEqual({ alerted: 2 });
    expect(await runPhoneAppInactivity(acc, after(seen, 12.5))).toEqual({ alerted: 0 });
    expect(await emailJobs(acc)).toEqual([{ payload: { configId: n.id, stage: 12, anchor: seen.toISOString() } }]);

    expect(await runPhoneAppInactivity(acc, after(seen, 13))).toEqual({ alerted: 2 });
    expect((await emailJobs(acc)).map((j) => j.payload.stage)).toEqual([12, 13]);

    for (const days of [14, 15, 40]) expect(await runPhoneAppInactivity(acc, after(seen, days))).toEqual({ alerted: 0 });
    expect(await stages(acc)).toEqual([10, 12, 13]);
    expect(await stages(acc, agentA)).toEqual([]);
    expect(await emailJobs(acc)).toHaveLength(2);
  });

  it('a number first found at day 12 gets the day 12 alert only', async () => {
    const acc = await workspace();
    const seen = ago(20 * DAY);
    await number(acc, { seen });
    await runPhoneAppInactivity(acc, after(seen, 12.2));
    expect(await stages(acc)).toEqual([12]);
  });

  it('two workers running the same check at once add one alert per admin', async () => {
    const acc = await workspace();
    const seen = ago(20 * DAY);
    await number(acc, { seen });
    await Promise.all([runPhoneAppInactivity(acc, after(seen, 12)), runPhoneAppInactivity(acc, after(seen, 12))]);
    expect(await alerts(acc)).toHaveLength(2);
    expect(await emailJobs(acc)).toHaveLength(1);
  });

  it('an echo ends the silent period and a new one starts from it', async () => {
    const acc = await workspace();
    const n = await number(acc, { seen: ago(11 * DAY) });
    await runPhoneAppInactivity(acc);
    expect(await stages(acc)).toEqual([10]);
    const at = ago(HOUR);
    await deliver(n.phoneNumberId, 'smb_message_echoes', echo(at));
    expect(await lastSeen(n.id)).toBe(at.getTime());
    expect(await runPhoneAppInactivity(acc)).toEqual({ alerted: 0 });
    expect(await runPhoneAppInactivity(acc, after(at, 10))).toEqual({ alerted: 2 });
    expect(await stages(acc)).toEqual([10, 10]);
  });

  it('stamps echoes that are not stored and address-book changes, by their own time and never backwards', async () => {
    const acc = await workspace();
    const n = await number(acc);
    const t = (hours: number) => ago(hours * HOUR);
    const reaction = t(10);
    await deliver(n.phoneNumberId, 'smb_message_echoes', echo(reaction, { type: 'reaction', text: undefined, reaction: { emoji: 'ok', message_id: 'wamid.x' } }));
    expect(await lastSeen(n.id)).toBe(reaction.getTime());
    expect(await all('SELECT id FROM messages WHERE account_id=$1', [acc])).toEqual([]);

    const added = t(8);
    await deliver(n.phoneNumberId, 'smb_app_state_sync', contactChange({ timestamp: unix(added) }));
    expect(await lastSeen(n.id)).toBe(added.getTime());
    const removed = t(6);
    await deliver(n.phoneNumberId, 'smb_app_state_sync', contactChange({ timestamp: unix(removed) }, 'remove'));
    expect(await lastSeen(n.id)).toBe(removed.getTime());
    // No timestamp, or an older redelivery: unchanged, and the row is not rewritten.
    const version = async () => (await all('SELECT xmin::text AS v FROM whatsapp_config WHERE id=$1', [n.id]))[0].v;
    const before = await version();
    await deliver(n.phoneNumberId, 'smb_app_state_sync', contactChange({}));
    await deliver(n.phoneNumberId, 'smb_message_echoes', echo(t(9)));
    expect(await lastSeen(n.id)).toBe(removed.getTime());
    expect(await version()).toBe(before);
  });

  it('imported history and its media never count as activity', async () => {
    const acc = await workspace();
    const n = await number(acc);
    const at = ago(HOUR);
    const customer = `9193${seed}`;
    await deliver(n.phoneNumberId, 'history', { history: [{ metadata: { phase: 0, chunk_order: 1, progress: 50 }, threads: [{ id: customer,
      messages: [{ from: businessDisplay, to: customer, id: `wamid.hist${seed}`, timestamp: unix(at), type: 'text', text: { body: 'Old' }, history_context: { status: 'READ' } }] }] }] });
    await deliver(n.phoneNumberId, 'history', { contacts: [{ wa_id: customer }], ...echo(at, { to: customer, type: 'image', text: undefined, image: { id: '123456', mime_type: 'image/jpeg' } }) });
    // Both were imported, so the missing stamp is not a missing delivery.
    expect(await all('SELECT id FROM messages WHERE account_id=$1', [acc])).toHaveLength(2);
    expect(await lastSeen(n.id)).toBeNull();
  });

  it('ignores ordinary, disconnected and offboarded numbers; an offboarding before the current connection does not count', async () => {
    const acc = await workspace();
    const seen = ago(12 * DAY + HOUR);
    await number(acc, { coexistence: false, seen });
    await number(acc, { status: 'disconnected', seen });
    await number(acc, { seen, event: ['ACCOUNT_OFFBOARDED', ago(DAY)] });
    await number(acc, { seen, event: ['PARTNER_REMOVED', ago(DAY)] });
    expect(await runPhoneAppInactivity(acc)).toEqual({ alerted: 0 });
    expect(await emailJobs(acc)).toEqual([]);
    const live = await number(acc, { seen, event: ['ACCOUNT_OFFBOARDED', ago(90 * DAY)] });
    expect(await runPhoneAppInactivity(acc)).toEqual({ alerted: 2 });
    expect((await emailJobs(acc)).map((j) => j.payload.configId)).toEqual([live.id]);
  });

  it('keeps workspaces apart', async () => {
    const a = await workspace(), b = await workspace(ownerB);
    const seen = ago(12 * DAY + HOUR);
    const nA = await number(a, { seen }), nB = await number(b, { seen });
    await runPhoneAppInactivity(a);
    expect(await alerts(a)).toHaveLength(2);
    expect(await alerts(b)).toEqual([]);
    expect(await emailJobs(b)).toEqual([]);
    await deliver(nA.phoneNumberId, 'smb_message_echoes', echo(ago(HOUR)));
    await deliver(nA.phoneNumberId, 'smb_app_state_sync', contactChange({ timestamp: unix(ago(60_000)) }));
    expect(await lastSeen(nB.id)).toBe(seen.getTime());
    const asB = { accountId: b, userId: ownerB, role: 'owner' as const };
    expect((await withTenant(asB, (tx) => listNumbers(tx, b))).map((n) => n.id)).toEqual([nB.id]);
    expect(await withTenant(asB, (tx) => listNumbers(tx, a))).toEqual([]);
    // An email job naming another workspace's number sends nothing.
    await sendPhoneAppInactivityEmail(a, { configId: nB.id, stage: 12, anchor: seen.toISOString() });
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it('with the switch off nothing is queued, alerted or sent, while stamping and Settings still work', async () => {
    vi.stubEnv('PHONE_APP_INACTIVITY_ALERTS_ENABLED', '');
    const acc = await workspace();
    const seen = ago(12 * DAY + HOUR);
    const n = await number(acc, { seen });
    expect(await schedulePhoneAppInactivity(Date.now(), true)).toBe(0);
    expect(await runPhoneAppInactivity(acc)).toEqual({ alerted: 0 });
    await sendPhoneAppInactivityEmail(acc, { configId: n.id, stage: 12, anchor: seen.toISOString() });
    expect(await checks(acc)).toEqual([]);
    expect(await emailJobs(acc)).toEqual([]);
    expect(await alerts(acc)).toEqual([]);
    expect(await intents(acc)).toEqual([]);
    expect(mail.sendMail).not.toHaveBeenCalled();
    const at = ago(HOUR);
    await deliver(n.phoneNumberId, 'smb_app_state_sync', contactChange({ timestamp: unix(at) }));
    const [row] = await withTenant({ accountId: acc, userId: ownerA, role: 'owner' }, (tx) => listNumbers(tx, acc));
    expect(row.coexistence?.phone_app).toEqual({ last_seen_at: at.toISOString(), seen: true, days: 0, level: 'ok' });
  });

  it('two schedulers queue one check per workspace and hour', async () => {
    const acc = await workspace(), empty = await workspace(ownerC);
    await number(acc);
    await number(acc);
    await number(empty, { status: 'disconnected' });
    const now = Date.now();
    await Promise.all([schedulePhoneAppInactivity(now, true), schedulePhoneAppInactivity(now, true)]);
    expect(await checks(acc)).toHaveLength(1);
    await schedulePhoneAppInactivity(now + HOUR, true);
    expect(await checks(acc)).toHaveLength(2);
    expect(await checks(empty)).toEqual([]);
  });

  describe('the direct email', () => {
    async function queued(days = 12) {
      const acc = await workspace();
      const n = await number(acc, { seen: ago(days * DAY + HOUR) });
      await runPhoneAppInactivity(acc);
      const [job] = await emailJobs(acc);
      return { acc, n, payload: job.payload as Record<string, unknown> };
    }

    it('goes once per language to owners and admins', async () => {
      const { acc, n, payload } = await queued();
      await q("INSERT INTO member_preferences(account_id,user_id,language) VALUES($1,$2,'es') ON CONFLICT (account_id,user_id) DO UPDATE SET language='es'", [acc, adminA]);
      await sendPhoneAppInactivityEmail(acc, payload);
      await sendPhoneAppInactivityEmail(acc, payload);
      const sent = mail.sendMail.mock.calls.map(([m]) => m);
      expect(sent.map((m) => m.to)).toEqual([[`${ownerA}@example.invalid`], [`${adminA}@example.invalid`]]);
      expect(sent[0].subject).toBe('Front desk: open the WhatsApp Business app on your phone');
      expect(sent[0].text).toContain('for 12 days');
      expect(sent[0].text).toContain('within 2 days');
      expect(sent[0].text).toContain('https://app.example.invalid/settings?tab=whatsapp');
      expect(sent[1].subject).toContain('abre la app WhatsApp Business');
      for (const m of sent) expect(m.text).not.toContain(n.phoneNumberId);
      expect(await intents(acc)).toEqual([{ status: 'accepted' }, { status: 'accepted' }]);
    });

    it('keeps an unclear result for review, never sends it again and logs nothing about it', async () => {
      const { acc, payload } = await queued(13);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      mail.sendMail.mockRejectedValue(new Error(`timeout for ${ownerA}@example.invalid`));
      await sendPhoneAppInactivityEmail(acc, payload);
      await sendPhoneAppInactivityEmail(acc, payload);
      expect(mail.sendMail).toHaveBeenCalledTimes(1);
      expect(await intents(acc)).toEqual([{ status: 'unknown' }]);
      expect(JSON.stringify(error.mock.calls)).not.toMatch(/example\.invalid|Front desk/);
      error.mockRestore();
    });

    it('a day-12 email that runs on day 13 is left to the day-13 email', async () => {
      const { acc, payload } = await queued();
      const late = after(new Date(payload.anchor as string), 13);
      await sendPhoneAppInactivityEmail(acc, payload, late);
      expect(mail.sendMail).not.toHaveBeenCalled();
      expect(await intents(acc)).toEqual([]);
      await sendPhoneAppInactivityEmail(acc, { ...payload, stage: 13 }, late);
      expect(mail.sendMail).toHaveBeenCalled();
    });

    it('is cancelled by activity or an offboarding since it was queued', async () => {
      const active = await queued();
      await deliver(active.n.phoneNumberId, 'smb_message_echoes', echo(ago(HOUR)));
      await sendPhoneAppInactivityEmail(active.acc, active.payload);
      const offboarded = await queued();
      await q("UPDATE whatsapp_config SET meta_account_event='ACCOUNT_OFFBOARDED', meta_account_event_at=now() WHERE id=$1", [offboarded.n.id]);
      await sendPhoneAppInactivityEmail(offboarded.acc, offboarded.payload);
      expect(mail.sendMail).not.toHaveBeenCalled();
      expect(await intents(active.acc)).toEqual([]);
    });
  });

  describe('with instant urgent emails (v1.3-a)', () => {
    const entries = (accountId: string) =>
      all('SELECT user_id, instant FROM notification_email_queue WHERE account_id=$1 ORDER BY user_id', [accountId]);
    const instantJobs = (accountId: string) =>
      all("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='inbox.notification_instant_email'", [accountId]);

    it('emails every owner and admin through the instant alert at day 12 and 13, with no direct email', async () => {
      vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
      const acc = await workspace();
      const seen = ago(20 * DAY);
      await number(acc, { seen });
      await runPhoneAppInactivity(acc, after(seen, 10));
      expect(await entries(acc)).toEqual([]);
      await runPhoneAppInactivity(acc, after(seen, 12));
      await runPhoneAppInactivity(acc, after(seen, 12.5));
      expect(await entries(acc)).toEqual([ownerA, adminA].sort().map((user_id) => ({ user_id, instant: true })));
      expect(await instantJobs(acc)).toEqual([{ payload: {} }]);
      await runPhoneAppInactivity(acc, after(seen, 13));
      expect(await entries(acc)).toHaveLength(4);
      expect(await instantJobs(acc)).toHaveLength(2);
      expect(await emailJobs(acc)).toEqual([]);
    });

    it('keeps the direct email in a workspace that took number quality off its list', async () => {
      vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
      const acc = await workspace();
      await q("INSERT INTO workspace_alert_settings(account_id,instant_events) VALUES($1,ARRAY['flow_failed'])", [acc]);
      const seen = ago(20 * DAY);
      await number(acc, { seen });
      await runPhoneAppInactivity(acc, after(seen, 12));
      expect(await entries(acc)).toEqual([]);
      expect(await instantJobs(acc)).toEqual([]);
      expect(await emailJobs(acc)).toHaveLength(1);
    });

    it('a direct email queued before the switch still goes, and the next check adds no second one', async () => {
      const acc = await workspace();
      await number(acc, { seen: ago(12 * DAY + HOUR) });
      await runPhoneAppInactivity(acc);
      const [job] = await emailJobs(acc);
      vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
      await runPhoneAppInactivity(acc);
      expect(await entries(acc)).toEqual([]);
      await sendPhoneAppInactivityEmail(acc, job.payload);
      expect(mail.sendMail).toHaveBeenCalledTimes(1);
    });

    it('turned on after the direct email was queued, forces no second email on an admin with in-app and email off', async () => {
      const acc = await workspace();
      const seen = ago(20 * DAY);
      await number(acc, { seen });
      await q("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email) VALUES($1,$2,'number_quality',false,false)", [acc, adminA]);
      await runPhoneAppInactivity(acc, after(seen, 12));
      expect(await emailJobs(acc)).toHaveLength(1);
      vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
      await runPhoneAppInactivity(acc, after(seen, 12.5));
      expect(await entries(acc)).toEqual([]);
      expect(await instantJobs(acc)).toEqual([]);
      // The next stage is a new email, and reaches that admin.
      await runPhoneAppInactivity(acc, after(seen, 13));
      expect(await entries(acc)).toEqual([ownerA, adminA].sort().map((user_id) => ({ user_id, instant: true })));
      expect(await emailJobs(acc)).toHaveLength(1);
    });

    it.each(['list', 'switch'])('the %s turned off after the instant email queues no direct one for that stage', async (off) => {
      vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
      const acc = await workspace();
      const seen = ago(20 * DAY);
      await number(acc, { seen });
      await runPhoneAppInactivity(acc, after(seen, 12));
      expect(await entries(acc)).toHaveLength(2);
      if (off === 'switch') vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', '');
      else await q("INSERT INTO workspace_alert_settings(account_id,instant_events) VALUES($1,ARRAY['flow_failed'])", [acc]);
      await runPhoneAppInactivity(acc, after(seen, 12.5));
      expect(await emailJobs(acc)).toEqual([]);
      await runPhoneAppInactivity(acc, after(seen, 13));
      expect((await emailJobs(acc)).map((job) => job.payload.stage)).toEqual([13]);
    });
  });

  it('listNumbers carries the activity only for a live coexistence number', async () => {
    const acc = await workspace();
    const live = await number(acc, { seen: ago(11 * DAY + HOUR) });
    const silent = await number(acc);
    const offboarded = await number(acc, { seen: ago(DAY), event: ['ACCOUNT_OFFBOARDED', ago(HOUR)] });
    const removed = await number(acc, { seen: ago(DAY), status: 'disconnected' });
    await q("UPDATE whatsapp_config SET access_token='' WHERE id=$1", [removed.id]);
    const ordinary = await number(acc, { coexistence: false });
    const rows = await withTenant({ accountId: acc, userId: ownerA, role: 'owner' }, (tx) => listNumbers(tx, acc));
    const of = (id: string) => rows.find((r) => r.id === id)!;
    expect(of(live.id).coexistence?.phone_app).toMatchObject({ seen: true, days: 11, level: 'warn' });
    expect(of(silent.id).coexistence?.phone_app).toMatchObject({ seen: false, days: 60, level: 'ok' });
    expect(of(offboarded.id).coexistence?.phone_app).toBeNull();
    expect(of(removed.id)).toMatchObject({ removed: true, coexistence: { phone_app: null } });
    expect(of(ordinary.id).coexistence).toBeNull();
  });
});
