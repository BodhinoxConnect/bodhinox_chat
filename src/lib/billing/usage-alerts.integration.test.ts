/// <reference types="vite/client" />
// Usage alerts (migration 20270102000000_usage_alerts_announcements) on PostgreSQL, run as the worker
// role: 80% and 100% of a finite limit notify the workspace's owners and admins once (in-app, and the
// email digest entry for a member who turned it on), never agents or viewers; a repeat run notifies
// nobody; a count limit re-arms only after usage drops below the threshold; a monthly limit alerts once
// per month however usage moves; the write path's notice suppresses a second alert; one workspace's
// usage never notifies or writes for another; the sweep lists only workspaces with a finite limit; and
// the console's "Near a limit" list shows workspace, limit, used and cap.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool,
  type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { runUsageAlerts } from './usage-alerts';
import { usagePeriod } from './usage';

const databases = fixtureDatabaseUrls();
const pool = () => fixtureOwnerPool();

async function override(accountId: string, limits: Record<string, number>) {
  await pool().query(`INSERT INTO account_entitlement_overrides(account_id, limits, reason, set_by_email)
    VALUES ($1, $2::jsonb, 'usage alert test', 'ops@bodhinox.test')
    ON CONFLICT (account_id) DO UPDATE SET limits = EXCLUDED.limits`, [accountId, JSON.stringify(limits)]);
}

/** Brings the workspace's live segments to exactly `n` (archiving or adding). */
async function segmentsTo(t: TenantFixture, n: number) {
  await pool().query('UPDATE segments SET archived_at = NULL WHERE account_id=$1', [t.accountId]);
  const live = (await pool().query('SELECT count(*)::int AS n FROM segments WHERE account_id=$1', [t.accountId])).rows[0].n as number;
  for (let i = live; i < n; i++)
    await pool().query("INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,'{\"conditions\":[]}')",
      [t.accountId, t.users.owner.userId, `Alerts ${i}-${Date.now()}`]);
  if (live > n)
    await pool().query(`UPDATE segments SET archived_at = now() WHERE id IN (
      SELECT id FROM segments WHERE account_id=$1 ORDER BY created_at DESC LIMIT $2)`, [t.accountId, live - n]);
}

const alertsFor = async (accountId: string) => (await pool().query(
  `SELECT user_id::text AS user_id, title, link, dedupe_key FROM notifications
   WHERE account_id=$1 AND type='billing' AND dedupe_key LIKE 'usage-limit:%' ORDER BY created_at, user_id`, [accountId])).rows;

describe.skipIf(!databases)('usage alerts on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  let platform: pg.Client | null = null;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'usagealerts' });
    ({ a, b } = pair);
    // Both workspaces have no subscription (unlimited) plus an override with finite limits.
    await override(a.accountId, { segments: 10, ai_tokens_monthly: 100, lists: 50 });
    await override(b.accountId, { segments: 10 });
    await segmentsTo(b, 0);
    if (process.env.TEST_PLATFORM_DATABASE_URL) {
      platform = new pg.Client({ connectionString: process.env.TEST_PLATFORM_DATABASE_URL });
      await platform.connect();
    }
  }, 60000);
  afterAll(async () => {
    await platform?.end();
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('lists only workspaces with a finite limit for the sweep', async () => {
    const listed = (await pool().query('SELECT account_id::text AS id FROM crm_accounts_with_finite_limits()')).rows.map((r) => r.id);
    expect(listed).toEqual(expect.arrayContaining([a.accountId, b.accountId]));
    await pool().query('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [b.accountId]);
    const without = (await pool().query('SELECT account_id::text AS id FROM crm_accounts_with_finite_limits()')).rows.map((r) => r.id);
    expect(without).not.toContain(b.accountId);
    await override(b.accountId, { segments: 10 });
    // The worker may run it; the app role may not.
    const worker = new pg.Client({ connectionString: databases!.worker });
    const app = new pg.Client({ connectionString: databases!.app });
    await worker.connect();
    await app.connect();
    try {
      await expect(worker.query('SELECT count(*) FROM crm_accounts_with_finite_limits()')).resolves.toBeTruthy();
      await expect(app.query('SELECT count(*) FROM crm_accounts_with_finite_limits()')).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('SELECT count(*) FROM usage_alerts')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await worker.end();
      await app.end();
    }
  });

  it('alerts owners and admins once at 80%, then once at 100%, and never another workspace', async () => {
    // a's admin wants the email digest for usage alerts too.
    await pool().query(`INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push)
      VALUES ($1,$2,'usage_limit',true,true,false)`, [a.accountId, a.users.admin.userId]);
    await segmentsTo(a, 7);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await alertsFor(a.accountId)).toEqual([]);

    await segmentsTo(a, 8);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:80']);
    const first = await alertsFor(a.accountId);
    expect(first.map((n) => n.user_id).sort()).toEqual([a.users.owner.userId, a.users.admin.userId].sort());
    expect(first[0].link).toBe('/settings?tab=plan');
    expect(first[0].title).toMatch(/80%/);
    const emails = (await pool().query(`SELECT user_id::text AS user_id FROM notification_email_queue
      WHERE account_id=$1 AND event='usage_limit'`, [a.accountId])).rows;
    expect(emails).toEqual([{ user_id: a.users.admin.userId }]);

    // Idempotent: the same usage again changes nothing.
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await alertsFor(a.accountId)).toHaveLength(2);

    await segmentsTo(a, 10);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:100']);
    expect(await alertsFor(a.accountId)).toHaveLength(4);

    // b's sweep sees b's usage only: nothing for b, nothing new for a, no rows of a written for b.
    expect(await runUsageAlerts(b.accountId)).toEqual([]);
    expect(await alertsFor(b.accountId)).toEqual([]);
    expect(await alertsFor(a.accountId)).toHaveLength(4);
    expect((await pool().query('SELECT count(*)::int AS n FROM usage_alerts WHERE account_id=$1', [b.accountId])).rows[0].n).toBe(0);
  });

  it('re-arms a count limit only after usage drops below the threshold', async () => {
    await segmentsTo(a, 7);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    const cleared = (await pool().query(`SELECT threshold, cleared_at FROM usage_alerts
      WHERE account_id=$1 AND limit_key='segments' ORDER BY threshold`, [a.accountId])).rows;
    expect(cleared.map((r) => [r.threshold, r.cleared_at !== null])).toEqual([[80, true], [100, true]]);

    await segmentsTo(a, 10);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:100']);
    expect(await alertsFor(a.accountId)).toHaveLength(6);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
  });

  it('alerts a monthly limit once per month, however usage moves', async () => {
    const period = usagePeriod();
    await pool().query(`INSERT INTO usage_counters(account_id, metric, period, value) VALUES ($1,'ai_tokens',$2,90)
      ON CONFLICT (account_id, metric, period) DO UPDATE SET value=90`, [a.accountId, period]);
    expect(await runUsageAlerts(a.accountId)).toEqual(['ai_tokens_monthly:80']);
    await pool().query("UPDATE usage_counters SET value=10 WHERE account_id=$1 AND metric='ai_tokens' AND period=$2", [a.accountId, period]);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    await pool().query("UPDATE usage_counters SET value=95 WHERE account_id=$1 AND metric='ai_tokens' AND period=$2", [a.accountId, period]);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    const rows = (await pool().query(`SELECT period, cleared_at FROM usage_alerts WHERE account_id=$1 AND limit_key='ai_tokens_monthly'`, [a.accountId])).rows;
    expect(rows).toEqual([{ period, cleared_at: null }]);
  });

  it('stays quiet when the write path already told the workspace this month', async () => {
    const period = usagePeriod();
    await pool().query(`INSERT INTO usage_notices(account_id, limit_key, period, threshold, limit_value, used_value)
      VALUES ($1,'lists',$2,80,50,40),($1,'lists',$2,100,50,50)`, [a.accountId, period]);
    const before = (await alertsFor(a.accountId)).length;
    const lists = (await pool().query('SELECT count(*)::int AS n FROM contact_lists WHERE account_id=$1 AND archived_at IS NULL', [a.accountId])).rows[0].n as number;
    for (let i = lists; i < 50; i++)
      await pool().query('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3)', [a.accountId, a.users.owner.userId, `Alerts list ${i}`]);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await alertsFor(a.accountId)).toHaveLength(before);
    // Armed all the same, so the console lists it.
    expect((await pool().query("SELECT count(*)::int AS n FROM usage_alerts WHERE account_id=$1 AND limit_key='lists' AND cleared_at IS NULL", [a.accountId])).rows[0].n).toBe(2);
  });

  it('gives the console workspace, limit, used and cap for armed alerts only', async () => {
    if (!platform) return;
    const rows = (await platform.query('SELECT * FROM crm_platform_near_limits(100)')).rows.filter((r) => [a.accountId, b.accountId].includes(r.account_id));
    expect(rows.map((r) => r.limit_key).sort()).toEqual(['ai_tokens_monthly', 'lists', 'segments']);
    expect(Object.keys(rows[0]).sort()).toEqual(['account_id', 'cap', 'checked_at', 'limit_key', 'used', 'workspace_name']);
    const segments = rows.find((r) => r.limit_key === 'segments');
    expect([Number(segments.used), Number(segments.cap)]).toEqual([10, 10]);
    // The platform role still reads no table.
    await expect(platform.query('SELECT count(*) FROM usage_alerts')).rejects.toMatchObject({ code: '42501' });
    // An upgrade (no finite limit left) clears what was armed.
    await pool().query('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a.accountId]);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    const after = (await platform.query('SELECT * FROM crm_platform_near_limits(100)')).rows.filter((r) => r.account_id === a.accountId);
    expect(after).toEqual([]);
  });
});
