/// <reference types="vite/client" />
// Usage alerts (migration 20270102000000_usage_alerts_announcements) on PostgreSQL, run as the worker
// role: 80% and 100% of a finite limit notify the workspace's owners and admins once (in-app, and the
// email digest entry for a member who turned it on), never agents or viewers; a repeat run notifies
// nobody; a count limit re-arms only after usage drops below the threshold; a monthly limit alerts once
// per month however usage moves; the write path's notice suppresses a second alert; one workspace's
// usage never notifies or writes for another; the sweep lists only workspaces with a finite limit; and
// the console's "Near a limit" list shows workspace, limit, used and cap.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool,
  type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { nearLimits } from '@/lib/platform/announcements';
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

  it('never says that included AI calling minutes are used up: that limit is soft and pauses nothing (ca1-a)', async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    try {
      await pool().query(`UPDATE account_entitlement_overrides SET features='{"voice_agent":true}', limits='{"voice_lines":5,"voice_minutes_included":10}' WHERE account_id=$1`, [b.accountId]);
      await pool().query(`INSERT INTO voice_calls(account_id,channel,direction,status,livekit_call_id,max_call_seconds,started_at,answered_at,ended_at,duration_seconds)
        VALUES($1,'pstn','inbound','completed','alerts-1',300,now(),now(),now(),600)`, [b.accountId]);
      await pool().query(`INSERT INTO voice_lines(account_id,label,phone_number) SELECT $1,'Line '||n,'9180'||lpad((extract(epoch FROM clock_timestamp())::bigint % 10000000)::text,7,'0')||n
        FROM generate_series(1,5) n`, [b.accountId]);
      expect(await runUsageAlerts(b.accountId)).toEqual(['voice_lines:100']); // the hard one still alerts
      expect(await alertsFor(b.accountId)).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
      for (const table of ['voice_calls', 'voice_lines', 'usage_alerts', 'usage_notices', 'notifications']) await pool().query(`DELETE FROM ${table} WHERE account_id=$1`, [b.accountId]);
      await pool().query("UPDATE account_entitlement_overrides SET features='{}', limits='{\"segments\":10}' WHERE account_id=$1", [b.accountId]);
    }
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

// v1.3-e: the workspace's own levels and recipients (workspace_alert_settings), USAGE_ALERT_SETTINGS_ENABLED.
describe.skipIf(!databases)('usage alerts with the workspace\u2019s own settings on PostgreSQL', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const settings = (accountId: string, thresholds: number[] | null, recipients: string[] | null) => pool().query(
    `INSERT INTO workspace_alert_settings(account_id, usage_thresholds, usage_recipients) VALUES ($1,$2,$3)
     ON CONFLICT (account_id) DO UPDATE SET usage_thresholds=EXCLUDED.usage_thresholds, usage_recipients=EXCLUDED.usage_recipients`,
    [accountId, thresholds, recipients]);
  const rows = async (accountId: string) => (await pool().query(`SELECT threshold, cleared_at IS NULL AS armed FROM usage_alerts
    WHERE account_id=$1 AND limit_key='segments' ORDER BY threshold`, [accountId])).rows.map((r) => [r.threshold, r.armed]);
  const reset = async (accountId: string) => {
    for (const table of ['notifications', 'usage_alerts', 'usage_notices', 'workspace_alert_settings'])
      await pool().query(`DELETE FROM ${table} WHERE account_id=$1`, [accountId]);
    await segmentsTo(a, 0);
  };
  const told = async (accountId: string) => (await alertsFor(accountId)).map((n) => n.user_id).sort();

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'usagelevels' }));
    await override(a.accountId, { segments: 10 });
    await override(b.accountId, { segments: 10 });
    await segmentsTo(b, 0);
  }, 60000);
  beforeEach(async () => { vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true'); await reset(a.accountId); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('warns once at 90% by default, with its own title', async () => {
    await segmentsTo(a, 9);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:90']);
    const alerts = await alertsFor(a.accountId);
    expect(alerts.map((n) => n.user_id).sort()).toEqual([a.users.owner.userId, a.users.admin.userId].sort());
    expect(alerts[0].title).toBe('90% of a plan limit used');
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await alertsFor(a.accountId)).toHaveLength(2);
    // usage_notices holds 80 and 100 only.
    expect((await pool().query('SELECT threshold FROM usage_notices WHERE account_id=$1', [a.accountId])).rows).toEqual([{ threshold: 80 }]);
  });

  it('ignores saved settings and writes no 90% row while the switch is off', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', '');
    await settings(a.accountId, [50, 100], [a.users.owner.userId]);
    await segmentsTo(a, 9);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:80']);
    expect(await rows(a.accountId)).toEqual([[80, true]]);
    expect((await alertsFor(a.accountId))[0].title).toBe('80% of a plan limit used');
    expect(await told(a.accountId)).toHaveLength(2);
  });

  it('never announces a lower level after a higher one was told', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', '');
    await segmentsTo(a, 10);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:100']);
    // Switched on with the limit already reached: the new 90% level is recorded, nobody is told again.
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await rows(a.accountId)).toEqual([[80, true], [90, true], [100, true]]);
    // The same when the write path told them about 100%.
    await reset(a.accountId);
    await segmentsTo(a, 10);
    await pool().query(`INSERT INTO usage_notices(account_id, limit_key, period, threshold, limit_value, used_value)
      VALUES ($1,'segments',$2,80,10,10),($1,'segments',$2,100,10,10)`, [a.accountId, usagePeriod()]);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await alertsFor(a.accountId)).toEqual([]);
  });

  it('clears the row of a removed level once usage is below it, and never repeats it before that', async () => {
    await settings(a.accountId, [50, 100], null);
    await segmentsTo(a, 6);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:50']);
    // Removed, then added back, at the same usage: no second notification.
    await settings(a.accountId, [70, 100], null);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await rows(a.accountId)).toEqual([[50, true]]);
    await settings(a.accountId, [50, 100], null);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await alertsFor(a.accountId)).toHaveLength(2);
    // A lower level than the removed one is old news too.
    await settings(a.accountId, [40, 100], null);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);

    await settings(a.accountId, [70, 100], null);
    await segmentsTo(a, 3);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await rows(a.accountId)).toEqual([[40, false], [50, false]]);
    await settings(a.accountId, [50, 100], null);
    await segmentsTo(a, 6);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:50']);
  });

  it('does not repeat a level after the switch goes off and on again', async () => {
    await override(a.accountId, { segments: 10, ai_tokens_monthly: 100 });
    const period = usagePeriod();
    const tokens = (value: number) => pool().query(`INSERT INTO usage_counters(account_id, metric, period, value) VALUES ($1,'ai_tokens',$2,$3)
      ON CONFLICT (account_id, metric, period) DO UPDATE SET value=EXCLUDED.value`, [a.accountId, period, value]);
    try {
      await tokens(92);
      await segmentsTo(a, 9);
      expect((await runUsageAlerts(a.accountId)).sort()).toEqual(['ai_tokens_monthly:90', 'segments:90']);
      const before = (await alertsFor(a.accountId)).length;
      vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', '');
      await tokens(95);
      expect(await runUsageAlerts(a.accountId)).toEqual([]);
      // The kept row shows today's usage, as the console reads the highest level.
      expect((await pool().query(`SELECT used_value::int AS used, cleared_at FROM usage_alerts
        WHERE account_id=$1 AND limit_key='ai_tokens_monthly' AND threshold=90`, [a.accountId])).rows).toEqual([{ used: 95, cleared_at: null }]);
      vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
      expect(await runUsageAlerts(a.accountId)).toEqual([]);
      expect(await alertsFor(a.accountId)).toHaveLength(before);
    } finally {
      await pool().query("DELETE FROM usage_counters WHERE account_id=$1 AND metric='ai_tokens'", [a.accountId]);
      await override(a.accountId, { segments: 10 });
    }
  });

  it('keeps levels under 80% out of the console list', async () => {
    if (!process.env.TEST_PLATFORM_DATABASE_URL) return;
    const listed = async () => (await nearLimits(100)).filter((r) => r.accountId === a.accountId).map((r) => [r.limitKey, r.used, r.cap]);
    await settings(a.accountId, [50, 100], null);
    await segmentsTo(a, 6);
    expect(await runUsageAlerts(a.accountId)).toEqual(['segments:50']);
    expect(await listed()).toEqual([]);
    await segmentsTo(a, 8);
    await runUsageAlerts(a.accountId);
    expect(await listed()).toEqual([['segments', 8, 10]]);
  });

  it('tells only the chosen people who are still owners or admins, else everyone', async () => {
    const { owner, admin, agent } = a.users;
    await settings(a.accountId, null, [owner.userId]);
    await segmentsTo(a, 9);
    await runUsageAlerts(a.accountId);
    expect(await told(a.accountId)).toEqual([owner.userId]);

    // Saved while an admin, an agent now: skipped, and not told at all.
    await reset(a.accountId);
    await settings(a.accountId, null, [owner.userId, agent.userId]);
    await segmentsTo(a, 9);
    await runUsageAlerts(a.accountId);
    expect(await told(a.accountId)).toEqual([owner.userId]);

    // Nobody chosen is left (a former member, and someone of another workspace): every owner and admin.
    await reset(a.accountId);
    await settings(a.accountId, null, [agent.userId, b.users.owner.userId]);
    await segmentsTo(a, 9);
    await runUsageAlerts(a.accountId);
    expect(await told(a.accountId)).toEqual([owner.userId, admin.userId].sort());
  });

  it('is not affected by another workspace\u2019s settings', async () => {
    await settings(b.accountId, [10, 100], [b.users.owner.userId]);
    await segmentsTo(a, 5);
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    expect(await rows(a.accountId)).toEqual([]);
  });
});
