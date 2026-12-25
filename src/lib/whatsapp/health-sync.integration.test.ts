import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { enqueueJob } from '@/lib/jobs/queue';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError, sendTextMessage } from './meta-api';
import { healthSyncDedupeKey, HEALTH_SYNC_JOB, syncNumberHealth, type FetchedHealth } from './health-sync';
import { listNumbers } from './numbers';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let numberA = '', numberB = '';
const dedupeKeys: string[] = [];

// Account-status fields are left out (unknown) unless a test sets them.
const health = (s: Partial<FetchedHealth>): FetchedHealth => ({
  quality_rating: null, messaging_limit_tier: null, name_status: null, code_verification_status: null,
  display_phone_number: '+1 555 0100', ...s,
});
const fetcher = (s: Partial<FetchedHealth>) => async () => health(s);
const alerts = async (accountId: string) =>
  (await owner.query(
    `SELECT user_id,title,whatsapp_config_id,dedupe_key FROM notifications
     WHERE account_id=$1 AND type='whatsapp_number_health' ORDER BY created_at,user_id`,
    [accountId],
  )).rows as { user_id: string; title: string; whatsapp_config_id: string; dedupe_key: string }[];

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp number health sync on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Health test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, adminA, agentA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Health A',$2),($3,'Health B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner')", [accountA, ownerA, adminA, agentA, accountB, ownerB]);
    const insert = async (accountId: string, userId: string, phone: string) => (await owner.query(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name)
       VALUES($1,$2,$3,$4,'connected','Sales line') RETURNING id`, [accountId, userId, phone, encrypt('test-only-token')],
    )).rows[0].id as string;
    numberA = await insert(accountA, ownerA, `91${seed}`);
    numberB = await insert(accountB, ownerB, `92${seed}`);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE dedupe_key=ANY($1::text[])', [dedupeKeys]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, adminA, agentA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('lists connected numbers for the worker, identifiers only', async () => {
    const rows = await getWorkerPrisma().$queryRaw<Record<string, string>[]>`SELECT * FROM crm_whatsapp_numbers_for_health_sync()`;
    expect(rows).toEqual(expect.arrayContaining([{ account_id: accountA, whatsapp_config_id: numberA }, { account_id: accountB, whatsapp_config_id: numberB }]));
    expect(Object.keys(rows[0]).sort()).toEqual(['account_id', 'whatsapp_config_id']);
    // The app role cannot call the cross-tenant projection.
    await expect(getPrisma().$queryRaw`SELECT * FROM crm_whatsapp_numbers_for_health_sync()`).rejects.toThrow();
  });

  it('deduplicates the scheduled job per number per window', async () => {
    const runAt = new Date(Date.now() + 365 * 86_400_000); // never claimed by other suites
    const key = healthSyncDedupeKey(numberA, Date.now());
    dedupeKeys.push(key);
    const first = await enqueueJob(HEALTH_SYNC_JOB, { configId: numberA }, { tenantId: accountA, dedupeKey: key, runAt });
    const again = await enqueueJob(HEALTH_SYNC_JOB, { configId: numberA }, { tenantId: accountA, dedupeKey: key, runAt });
    expect(again).toBe(first);
    expect((await owner.query('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [key])).rows[0].n).toBe(1);
  });

  it('stores health, alerts owners and admins once per change, and never twice', async () => {
    const first = await syncNumberHealth({ accountId: accountA, configId: numberA, fetchHealth: fetcher({ quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K', name_status: 'APPROVED', code_verification_status: 'VERIFIED' }) });
    expect(first).toMatchObject({ status: 'synced', changes: [], notified: 0 });
    const row = (await owner.query('SELECT quality_rating,messaging_limit_tier,name_status,code_verification_status,health_checked_at,display_phone_number FROM whatsapp_config WHERE id=$1', [numberA])).rows[0];
    // The display phone is kept as digits, so Meta's per-number webhooks can find the number.
    expect(row).toMatchObject({ quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K', name_status: 'APPROVED', code_verification_status: 'VERIFIED', display_phone_number: '15550100' });
    expect(row.health_checked_at).toBeInstanceOf(Date);

    const drop = await syncNumberHealth({ accountId: accountA, configId: numberA, fetchHealth: fetcher({ quality_rating: 'YELLOW', messaging_limit_tier: 'TIER_1K' }) });
    expect(drop).toMatchObject({ status: 'synced', notified: 2 });
    // Concurrent and repeated runs with the same answer add nothing.
    await Promise.all([1, 2, 3].map(() => syncNumberHealth({ accountId: accountA, configId: numberA, fetchHealth: fetcher({ quality_rating: 'YELLOW' }) })));
    const rows = await alerts(accountA);
    expect(rows.map((r) => r.user_id).sort()).toEqual([ownerA, adminA].sort());
    expect(rows.every((r) => r.title === 'WhatsApp number quality dropped' && r.whatsapp_config_id === numberA)).toBe(true);
    expect(await alerts(accountB)).toEqual([]);

    // A replayed insert of the same change is a no-op (unique dedupe index).
    const replay = await owner.query(
      `INSERT INTO notifications(account_id,user_id,type,title,dedupe_key) VALUES($1,$2,'whatsapp_number_health','x',$3) ON CONFLICT DO NOTHING`,
      [accountA, ownerA, rows[0].dedupe_key],
    );
    expect(replay.rowCount).toBe(0);
  });

  it('shows each alert only to its recipient', async () => {
    const seen = async (userId: string, role: 'owner' | 'admin' | 'agent') =>
      withTenant({ accountId: accountA, userId, role }, (tx) => tx.$queryRaw<{ user_id: string }[]>`
        SELECT user_id FROM notifications WHERE type='whatsapp_number_health'`);
    expect((await seen(adminA, 'admin')).map((r) => r.user_id)).toEqual([adminA]);
    expect(await seen(agentA, 'agent')).toEqual([]);
  });

  it('records a Meta failure without losing the last good health, then recovers', async () => {
    const failed = await syncNumberHealth({
      accountId: accountA, configId: numberA,
      fetchHealth: async () => { throw new MetaApiError('Invalid OAuth access token', { code: 190, httpStatus: 401 }); },
    });
    expect(failed).toEqual({ status: 'error', error: 'token' });
    let row = (await owner.query('SELECT quality_rating,health_error,health_error_at FROM whatsapp_config WHERE id=$1', [numberA])).rows[0];
    expect(row).toMatchObject({ quality_rating: 'YELLOW', health_error: 'token' });
    expect(row.health_error_at).toBeInstanceOf(Date);
    // The first token error alerts each owner and admin once; the next cycle's repeat adds nothing.
    await syncNumberHealth({ accountId: accountA, configId: numberA,
      fetchHealth: async () => { throw new MetaApiError('Invalid OAuth access token', { code: 190, httpStatus: 401 }); } });
    const reconnect = (await alerts(accountA)).filter((r) => r.title === 'WhatsApp number needs reconnecting');
    expect(reconnect.map((r) => r.user_id).sort()).toEqual([ownerA, adminA].sort());
    await syncNumberHealth({ accountId: accountA, configId: numberA, fetchHealth: fetcher({ quality_rating: 'YELLOW' }) });
    row = (await owner.query('SELECT health_error,health_error_at FROM whatsapp_config WHERE id=$1', [numberA])).rows[0];
    expect(row).toEqual({ health_error: null, health_error_at: null });
  });

  it('a refused token shows "reconnect needed" and pauses only that number\'s sending campaigns, without disconnecting it', async () => {
    const campaign = async (accountId: string, userId: string, configId: string, status: string, kind = 'standard') => (await owner.query(
      `INSERT INTO broadcasts(account_id,user_id,name,template_name,status,kind,whatsapp_config_id)
       VALUES($1,$2,'Token test','hello_world',$3,$4,$5) RETURNING id`, [accountId, userId, status, kind, configId],
    )).rows[0].id as string;
    const sending = await campaign(accountA, ownerA, numberA, 'sending');
    const scheduled = await campaign(accountA, ownerA, numberA, 'scheduled');
    const api = await campaign(accountA, ownerA, numberA, 'sending', 'api');
    const otherWorkspace = await campaign(accountB, ownerB, numberB, 'sending');
    const statusOf = async (id: string) => (await owner.query('SELECT status, paused_at, pause_reason FROM broadcasts WHERE id=$1', [id])).rows[0];

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await syncNumberHealth({ accountId: accountA, configId: numberA,
      fetchHealth: async () => { throw new MetaApiError('Invalid OAuth access token', { code: 190, httpStatus: 401 }); } });
    expect((await statusOf(sending)).status).toBe('paused');
    expect((await statusOf(sending)).paused_at).toBeInstanceOf(Date);
    expect((await statusOf(sending)).pause_reason).toBe('token_invalid');
    expect((await statusOf(scheduled)).status).toBe('scheduled');
    expect((await statusOf(api)).status).toBe('sending');
    expect((await statusOf(otherWorkspace)).status).toBe('sending');
    const audit = (await owner.query("SELECT resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='campaigns.paused'", [accountA])).rows;
    expect(audit).toEqual([{ resource_id: sending, metadata: { broadcast_id: sending, reason: 'whatsapp_token_invalid', whatsapp_config_id: numberA } }]);

    // Still connected; listed as needing a reconnect (to every member), the other workspace's number not.
    expect((await owner.query('SELECT status FROM whatsapp_config WHERE id=$1', [numberA])).rows[0].status).toBe('connected');
    const listed = await withTenant({ accountId: accountA, userId: agentA, role: 'agent' }, (tx) => listNumbers(tx, accountA));
    expect(listed.find((n) => n.id === numberA)?.needs_reconnect).toBe(true);
    expect((await withTenant({ accountId: accountB, userId: ownerB, role: 'owner' }, (tx) => listNumbers(tx, accountB)))[0].needs_reconnect).toBe(false);

    // A good sync (as after reconnecting) clears it; the paused campaign waits for an admin to resume it.
    await syncNumberHealth({ accountId: accountA, configId: numberA, fetchHealth: fetcher({ quality_rating: 'YELLOW' }) });
    expect((await withTenant({ accountId: accountA, userId: agentA, role: 'agent' }, (tx) => listNumbers(tx, accountA)))
      .find((n) => n.id === numberA)?.needs_reconnect).toBe(false);
    expect((await statusOf(sending)).status).toBe('paused');
    await owner.query('DELETE FROM broadcasts WHERE id=ANY($1::uuid[])', [[sending, scheduled, api, otherWorkspace]]);
  });

  it('lets an admin sync on demand under tenant RLS, but not an agent or another workspace', async () => {
    const asAdmin = { accountId: accountA, userId: adminA, role: 'admin' as const };
    const result = await syncNumberHealth({ accountId: accountA, configId: numberA, tenant: asAdmin, db: getPrisma(), fetchHealth: fetcher({ quality_rating: 'YELLOW', name_status: 'DECLINED' }) });
    expect(result).toMatchObject({ status: 'synced', notified: 2 });
    expect((await alerts(accountA)).filter((r) => r.title === 'WhatsApp display name rejected')).toHaveLength(2);
    // An agent can read the row, but RLS hides it from the locking write, so nothing changes.
    expect(await syncNumberHealth({
      accountId: accountA, configId: numberA, tenant: { accountId: accountA, userId: agentA, role: 'agent' }, db: getPrisma(),
      fetchHealth: fetcher({ quality_rating: 'RED' }),
    })).toEqual({ status: 'not_found' });
    expect((await owner.query('SELECT quality_rating FROM whatsapp_config WHERE id=$1', [numberA])).rows[0].quality_rating).toBe('YELLOW');
    // Workspace B cannot see A's number at all.
    expect(await syncNumberHealth({ accountId: accountB, configId: numberA, tenant: { accountId: accountB, userId: ownerB, role: 'owner' }, db: getPrisma(), fetchHealth: fetcher({}) }))
      .toEqual({ status: 'not_found' });
  });

  it('a send refused with Meta 190 marks that number at once and alerts its admins once; the intent fails, never unknown', async () => {
    const phone = `92${seed}`;
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({ error: {
      message: 'Error validating access token: Session has expired.', type: 'OAuthException', code: 190, error_subcode: 463, fbtrace_id: 'AbCdEfTest' } }),
    { status: 401, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchStub);
    try {
      const send = () => sendTextMessage({ phoneNumberId: phone, accessToken: 'test-only-token', to: '919800000201', text: 'hello' });
      // Through the outbound intent, as every queued send is: a classified rejection, so no blind retry.
      const key = `health-190:${randomUUID()}`;
      await expect(dispatchOnce(accountB, key, send)).rejects.toMatchObject({ name: 'MetaApiError', code: 190 });
      const intent = (await owner.query('SELECT status,last_error FROM outbound_intents WHERE account_id=$1 AND idempotency_key=$2', [accountB, `${accountB}:${key}`])).rows;
      expect(intent).toEqual([{ status: 'failed', last_error: 'Provider rejected the request' }]);
      let row = (await owner.query('SELECT health_error,health_error_at FROM whatsapp_config WHERE id=$1', [numberB])).rows[0];
      expect(row.health_error).toBe('token');
      expect(row.health_error_at).toBeInstanceOf(Date);
      let rows = await alerts(accountB);
      expect(rows).toEqual([{ user_id: ownerB, title: 'WhatsApp number needs reconnecting', whatsapp_config_id: numberB, dedupe_key: expect.stringMatching(/^wa-health:/) }]);
      // Concurrent sends on the same revoked token, and a later one, alert nobody again.
      await Promise.all([1, 2, 3].map(() => send().catch(() => undefined)));
      rows = await alerts(accountB);
      expect(rows).toHaveLength(1);
      // Workspace A's number and alerts are untouched.
      row = (await owner.query('SELECT health_error FROM whatsapp_config WHERE id=$1', [numberA])).rows[0];
      expect(row.health_error).toBeNull();
      expect((await alerts(accountA)).filter((r) => r.whatsapp_config_id === numberB)).toEqual([]);
      // A non-token rejection does not mark the number.
      fetchStub.mockImplementation(async () => new Response(JSON.stringify({ error: { message: 'Re-engagement message', code: 131047 } }), { status: 400 }));
      await owner.query('UPDATE whatsapp_config SET health_error=NULL, health_error_at=NULL WHERE id=$1', [numberB]);
      await expect(send()).rejects.toMatchObject({ code: 131047 });
      expect((await owner.query('SELECT health_error FROM whatsapp_config WHERE id=$1', [numberB])).rows[0].health_error).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stores the WABA status, alerts owners and admins once about a missing payment method, and keeps unknowns', async () => {
    const asAdmin = { accountId: accountA, userId: adminA, role: 'admin' as const };
    const sync = (s: Partial<FetchedHealth>) =>
      syncNumberHealth({ accountId: accountA, configId: numberA, tenant: asAdmin, db: getPrisma(), fetchHealth: fetcher(s) });
    expect(await sync({ payment_method_status: 'missing', business_verification_status: 'NOT_VERIFIED', account_review_status: 'PENDING' }))
      .toMatchObject({ status: 'synced', notified: 2 });
    const status = 'SELECT payment_method_status,business_verification_status,account_review_status FROM whatsapp_config WHERE id=$1';
    expect((await owner.query(status, [numberA])).rows[0])
      .toEqual({ payment_method_status: 'missing', business_verification_status: 'NOT_VERIFIED', account_review_status: 'PENDING' });
    const missing = async () => (await alerts(accountA)).filter((r) => r.title === 'Add a payment method in WhatsApp Manager');
    expect((await missing()).map((r) => r.user_id).sort()).toEqual([ownerA, adminA].sort());
    // A refused read (fields absent) keeps what was stored and alerts nobody again.
    await sync({ payment_method_status: 'missing' });
    await sync({});
    expect((await owner.query(status, [numberA])).rows[0].account_review_status).toBe('PENDING');
    expect(await missing()).toHaveLength(2);
    expect((await alerts(accountB)).some((r) => r.title === 'Add a payment method in WhatsApp Manager')).toBe(false);
    // Only Meta-shaped values fit the columns.
    await expect(owner.query("UPDATE whatsapp_config SET payment_method_status='maybe' WHERE id=$1", [numberA])).rejects.toThrow(/check/i);
    await expect(owner.query("UPDATE whatsapp_config SET account_review_status='<b>' WHERE id=$1", [numberA])).rejects.toThrow(/check/i);
  });

  it('finish-setup progress and dismissal stay inside the workspace', async () => {
    const { loadSetupProgress } = await import('./numbers');
    const { dismissSetupChecklist } = await import('./number-admin');
    const waba = `77${seed}`;
    await owner.query("UPDATE whatsapp_config SET waba_id=$2, onboarded_via='embedded_signup' WHERE id=$1", [numberA, waba]);
    const asAdmin = { accountId: accountA, userId: adminA, role: 'admin' as const };
    const progress = () => withTenant(asAdmin, (tx) => loadSetupProgress(tx, accountA, [{ id: numberA, waba_id: waba }]), getPrisma());
    // Another workspace's approved template and sent message never count.
    await owner.query("INSERT INTO message_templates(account_id,user_id,name,body_text,status,waba_id) VALUES($1,$2,'b_tpl','Hi','APPROVED',$3)", [accountB, ownerB, waba]);
    expect((await progress()).get(numberA)).toEqual({ approved_template: false, test_message_sent: false });
    await owner.query("INSERT INTO message_templates(account_id,user_id,name,body_text,status,waba_id) VALUES($1,$2,'a_tpl','Hi','PENDING',$3)", [accountA, ownerA, waba]);
    expect((await progress()).get(numberA)?.approved_template).toBe(false);
    await owner.query("UPDATE message_templates SET status='APPROVED' WHERE account_id=$1 AND name='a_tpl'", [accountA]);
    const contact = randomUUID(), conversation = randomUUID();
    await owner.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Setup test','14155550901')", [contact, accountA, ownerA]);
    await owner.query('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5)', [conversation, accountA, ownerA, contact, numberA]);
    await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_text,status) VALUES($1,$2,'customer','hello','sent')", [accountA, conversation]);
    expect((await progress()).get(numberA)).toEqual({ approved_template: true, test_message_sent: false });
    await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_text,status) VALUES($1,$2,'agent','hi back','delivered')", [accountA, conversation]);
    expect((await progress()).get(numberA)).toEqual({ approved_template: true, test_message_sent: true });

    // Workspace B cannot dismiss A's checklist; A's admin can.
    expect(await withTenant({ accountId: accountB, userId: ownerB, role: 'owner' }, (tx) => dismissSetupChecklist(tx, accountB, numberA), getPrisma())).toBe(false);
    expect((await owner.query('SELECT setup_checklist_dismissed_at FROM whatsapp_config WHERE id=$1', [numberA])).rows[0].setup_checklist_dismissed_at).toBeNull();
    expect(await withTenant(asAdmin, (tx) => dismissSetupChecklist(tx, accountA, numberA), getPrisma())).toBe(true);
    expect((await owner.query('SELECT setup_checklist_dismissed_at FROM whatsapp_config WHERE id=$1', [numberA])).rows[0].setup_checklist_dismissed_at).toBeInstanceOf(Date);
    await owner.query('DELETE FROM message_templates WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
  });

  it('keeps the alert when its number is deleted', async () => {
    await owner.query('DELETE FROM whatsapp_config WHERE id=$1', [numberA]);
    const rows = await alerts(accountA);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.whatsapp_config_id === null)).toBe(true);
  });
});
