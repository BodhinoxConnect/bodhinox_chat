// WABA-level webhook fields on PostgreSQL (worker connection, tenant transaction), with Meta's
// reference payloads: each field updates the right columns of the right number, owners and admins
// are alerted once (no PIN, requester or free text stored), an older or replayed delivery changes
// nothing, an unmatched number is reported rather than guessed, and another workspace is untouched.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { listNumbers } from './numbers';
import { handleWabaWebhookChange } from './waba-webhooks';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
const wabaA = `51${seed}`, wabaB = `52${seed}`;
const phone1 = '15550783881', phone2 = `1555${seed.slice(-7)}`;
let owner: pg.Client;
let n1: string, n2: string, b1: string;

const t = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const deliver = (accountId: string, field: string, value: unknown, iso: string, wabaId = wabaA) =>
  handleWabaWebhookChange(accountId, { field, value, wabaId, entryTime: t(iso) }, { now: new Date('2026-12-10T00:00:00Z') });
const row = async (id: string) => (await owner.query(
  `SELECT messaging_limit_tier, name_status, quality_rating, health_event_at, meta_account_event, meta_account_detail FROM whatsapp_config WHERE id=$1`, [id])).rows[0];
const notes = async (accountId: string, like: string) => (await owner.query(
  'SELECT user_id::text, title, body FROM notifications WHERE account_id=$1 AND title LIKE $2 ORDER BY user_id', [accountId, like])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WABA webhook fields on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const users = [ownerA, adminA, agentA, ownerB];
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'WABA webhook test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'WABA hooks A',$2),($3,'WABA hooks B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner')",
      [accountA, ownerA, adminA, agentA, accountB, ownerB]);
    const add = async (accountId: string, userId: string, wabaId: string, display: string | null, name: string) => (await owner.query(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,connected_at,display_name,display_phone_number,
         messaging_limit_tier,quality_rating,name_status,health_checked_at)
       VALUES($1,$2,$3,$4,$5,'connected','2026-11-01T00:00:00Z',$6,$7,'TIER_2K','GREEN','APPROVED','2026-11-15T00:00:00Z') RETURNING id`,
      [accountId, userId, `9${seed}${Math.floor(Math.random() * 1e5)}`, wabaId, encrypt('test-only-token'), name, display])).rows[0].id as string;
    n1 = await add(accountA, ownerA, wabaA, phone1, 'Sales');
    n2 = await add(accountA, ownerA, wabaA, phone2, 'Support');
    b1 = await add(accountB, ownerB, wabaB, phone1, 'Other workspace');
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, adminA, agentA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('phone_number_quality_update: stores the tier on that number, alerts owners and admins once, queues a health read', async () => {
    const value = { display_phone_number: phone1, event: 'THROUGHPUT_UPGRADE', old_limit: 'TIER_2K', current_limit: 'TIER_UNLIMITED', max_daily_conversations_per_business: 'TIER_10K' };
    expect(await deliver(accountA, 'phone_number_quality_update', value, '2026-12-01T00:00:00Z')).toEqual({ handled: true });
    expect(await row(n1)).toMatchObject({ messaging_limit_tier: 'TIER_10K', health_event_at: new Date('2026-12-01T00:00:00Z') });
    expect(await row(n2)).toMatchObject({ messaging_limit_tier: 'TIER_2K', health_event_at: null });
    const alerts = await notes(accountA, 'WhatsApp messaging limit changed');
    expect(alerts.map((a) => a.user_id).sort()).toEqual([ownerA, adminA].sort());
    const jobs = await owner.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='whatsapp.health_sync'", [accountA]);
    expect(jobs.rows.map((j) => j.payload)).toEqual([{ configId: n1 }]);

    // A replay alerts nobody again and queues nothing new; an older delivery changes nothing.
    await deliver(accountA, 'phone_number_quality_update', value, '2026-12-01T00:00:00Z');
    expect(await notes(accountA, 'WhatsApp messaging limit changed')).toHaveLength(2);
    expect((await owner.query("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type='whatsapp.health_sync'", [accountA])).rowCount).toBe(1);
    await deliver(accountA, 'phone_number_quality_update', { ...value, max_daily_conversations_per_business: 'TIER_250' }, '2026-11-30T00:00:00Z');
    expect(await row(n1)).toMatchObject({ messaging_limit_tier: 'TIER_10K' });
    // The other workspace's number with the same display phone is untouched.
    expect(await row(b1)).toMatchObject({ messaging_limit_tier: 'TIER_2K', health_event_at: null });
  });

  it('phone_number_name_update: a rejection is stored and alerted; a later approval replaces it', async () => {
    await deliver(accountA, 'phone_number_name_update',
      { display_phone_number: phone2, decision: 'REJECTED', requested_verified_name: 'Lucky Shrub', rejection_reason: 'NAME_FORMAT_UNACCEPTABLE' }, '2026-12-02T00:00:00Z');
    expect(await row(n2)).toMatchObject({ name_status: 'REJECTED' });
    expect(await notes(accountA, 'WhatsApp display name rejected')).toHaveLength(2);
    await deliver(accountA, 'phone_number_name_update', { display_phone_number: phone2, decision: 'APPROVED', requested_verified_name: 'Lucky Shrub', rejection_reason: null }, '2026-12-03T00:00:00Z');
    expect(await row(n2)).toMatchObject({ name_status: 'APPROVED' });
  });

  it('a number whose display phone is unknown is reported, never guessed', async () => {
    expect(await deliver(accountA, 'phone_number_name_update', { display_phone_number: '15559990000', decision: 'APPROVED' }, '2026-12-03T00:00:00Z'))
      .toEqual({ handled: false, reason: 'no_number', event: 'APPROVED' });
    // A workspace with no number of this WABA matches nothing and changes nothing.
    expect(await deliver(accountB, 'business_capability_update', { max_daily_conversations_per_business: 2000 }, '2026-12-03T00:00:00Z'))
      .toEqual({ handled: false, reason: 'no_number', event: null });
  });

  it('business_capability_update: the business limit applies to every connected number of the WABA', async () => {
    await deliver(accountA, 'business_capability_update', { max_daily_conversations_per_business: 100000, max_phone_numbers_per_waba: 25 }, '2026-12-04T00:00:00Z');
    expect(await row(n1)).toMatchObject({ messaging_limit_tier: 'TIER_100K' });
    expect(await row(n2)).toMatchObject({ messaging_limit_tier: 'TIER_100K' });
  });

  it('account_review_update and account_alerts show in Settings until Meta clears them, never hiding an account restriction', async () => {
    await deliver(accountA, 'account_review_update', { decision: 'REJECTED' }, '2026-12-05T00:00:00Z');
    const shown = async () => (await withTenant({ accountId: accountA, userId: ownerA, role: 'owner' }, (tx) => listNumbers(tx, accountA), getPrisma()))
      .find((n) => n.id === n1)?.account_issue ?? null;
    expect(await shown()).toMatchObject({ event: 'ACCOUNT_REVIEW_UPDATE', detail: 'REJECTED' });
    expect(await notes(accountA, 'Meta rejected the WhatsApp Business Account review')).toHaveLength(2);
    await deliver(accountA, 'account_review_update', { decision: 'APPROVED' }, '2026-12-06T00:00:00Z');
    expect(await shown()).toBeNull();

    const alert = { entity_type: 'BUSINESS', entity_id: '506914307656634', alert_info: { alert_severity: 'WARNING', alert_status: 'ACTIVE',
      alert_type: 'INCREASED_CAPABILITIES_ELIGIBILITY_DEFERRED', alert_description: 'Limits cannot be increased for your business Acme Pvt Ltd.' } };
    await deliver(accountA, 'account_alerts', alert, '2026-12-07T00:00:00Z');
    expect(await shown()).toMatchObject({ event: 'ACCOUNT_ALERT', detail: 'WARNING, INCREASED_CAPABILITIES_ELIGIBILITY_DEFERRED' });
    // Meta's free-text description is never stored.
    const stored = (await owner.query('SELECT * FROM whatsapp_config WHERE account_id=$1', [accountA])).rows;
    expect(JSON.stringify(stored)).not.toContain('Acme Pvt Ltd');
    await deliver(accountA, 'account_alerts', { ...alert, alert_info: { ...alert.alert_info, alert_status: 'NONE' } }, '2026-12-08T00:00:00Z');
    expect(await shown()).toBeNull();

    // A current restriction (account_update) stays on screen when an alert arrives.
    await owner.query("UPDATE whatsapp_config SET meta_account_event='ACCOUNT_RESTRICTION', meta_account_detail='RESTRICTED_BIZ_INITIATED_MESSAGING', meta_account_event_at='2026-12-08T12:00:00Z' WHERE id=$1", [n1]);
    await deliver(accountA, 'account_alerts', alert, '2026-12-09T00:00:00Z');
    expect(await shown()).toMatchObject({ event: 'ACCOUNT_RESTRICTION' });
    const audit = await owner.query("SELECT metadata->>'event' AS event FROM audit_logs WHERE account_id=$1 AND action='whatsapp_account.meta_update' ORDER BY created_at", [accountA]);
    expect(audit.rows.map((r) => r.event)).toEqual(['ACCOUNT_REVIEW_UPDATE', 'ACCOUNT_REVIEW_UPDATE', 'ACCOUNT_ALERT', 'ACCOUNT_ALERT', 'ACCOUNT_ALERT']);
  });

  it('security: owners and admins (not agents) hear the PIN changed, once; no PIN or requester id is kept', async () => {
    const value = { display_phone_number: phone1, event: 'PIN_CHANGED', requester: '61555822107539' };
    await deliver(accountA, 'security', value, '2026-12-09T00:00:00Z');
    await deliver(accountA, 'security', value, '2026-12-09T00:00:00Z');
    const alerts = await notes(accountA, 'WhatsApp two-step PIN changed');
    expect(alerts.map((a) => a.user_id).sort()).toEqual([ownerA, adminA].sort());
    expect(alerts[0].body).toMatch(/^Sales: /);
    const everything = JSON.stringify([
      (await owner.query('SELECT * FROM notifications WHERE account_id=$1', [accountA])).rows,
      (await owner.query('SELECT * FROM audit_logs WHERE account_id=$1', [accountA])).rows,
    ]);
    expect(everything).not.toContain('61555822107539');
    expect(await deliver(accountA, 'security', { display_phone_number: phone1, event: 'SOMETHING_NEW' }, '2026-12-09T00:00:00Z'))
      .toEqual({ handled: false, reason: 'unhandled', event: 'SOMETHING_NEW' });
  });
});
