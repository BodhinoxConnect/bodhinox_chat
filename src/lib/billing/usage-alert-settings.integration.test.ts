// v1.3-e on PostgreSQL: who may read and save the usage alert settings, who can be chosen, what the worker may
// write, and the checks of migration 20270215400000_usage_alert_settings.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { loadAlertSettings, saveAlertSettings, URGENT_ALERT_EVENTS } from '@/lib/notifications/alert-settings';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { usagePeriod } from './usage';
import { loadUsageAlertSettings, saveUsageAlertSettings, type UsageAlertSettingsInput } from './usage-alert-settings';

const databases = fixtureDatabaseUrls();
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const input = (over: Partial<UsageAlertSettingsInput> = {}): UsageAlertSettingsInput => ({ thresholds: [80, 90, 100], recipients: null, spend_alert_amount: null, ...over });
const row = async (accountId: string) => (await q(`SELECT instant_events, usage_thresholds, usage_recipients::text[] AS usage_recipients, spend_alert_amount::text AS amount,
  spend_alert_currency AS currency, spend_alert_notified_period AS period, updated_by FROM workspace_alert_settings WHERE account_id=$1`, [accountId]))[0];
const cost = (accountId: string, currency: string, amount: number, daysAgo = 0, waba = '1') => q(`INSERT INTO whatsapp_message_costs
  (account_id, waba_id, day, category, pricing_type, country, volume, cost, currency)
  VALUES ($1,$2,(now() AT TIME ZONE 'Asia/Kolkata')::date - $3::int,'marketing','regular','IN',10,$4,$5)`, [accountId, waba, daysAgo, amount, currency]);

describe.skipIf(!databases)('usage alert settings on PostgreSQL (v1.3-e)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'usagesettings' })); }, 60000);
  beforeEach(async () => {
    for (const table of ['workspace_alert_settings', 'whatsapp_message_costs'])
      await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[a.accountId, b.accountId]]);
  });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('answers the defaults and the owners and admins of this workspace only', async () => {
    const view = await loadUsageAlertSettings(a.users.admin.context);
    expect(view.settings).toEqual({ thresholds: [80, 90, 100], recipients: null, spend_alert_amount: null, spend_alert_currency: null });
    expect(view.admins.map((m) => m.user_id).sort()).toEqual([a.users.owner.userId, a.users.admin.userId].sort());
    expect(Object.keys(view.admins[0]).sort()).toEqual(['name', 'role', 'user_id']);
    expect(view.spend).toEqual({ currency: null, month_to_date: 0, synced_at: null });
  });

  it('saves for the admin with an audit row that names nobody and no amount', async () => {
    await cost(a.accountId, 'INR', 250.5);
    await cost(a.accountId, 'USD', 3, 1, '2');
    const saved = await saveUsageAlertSettings(a.users.admin.context, input({ thresholds: [60, 100], recipients: [a.users.owner.userId], spend_alert_amount: 987654.32 }));
    expect(saved.settings).toEqual({ thresholds: [60, 100], recipients: [a.users.owner.userId], spend_alert_amount: 987654.32, spend_alert_currency: 'INR' });
    expect(saved.spend).toMatchObject({ currency: 'INR', month_to_date: 250.5 });
    expect(await loadUsageAlertSettings(a.users.owner.context)).toEqual(saved);
    expect(await row(a.accountId)).toMatchObject({ updated_by: a.users.admin.userId });
    const audit = await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='usage_alert_settings.updated'", [a.accountId]);
    expect(audit).toEqual([{ user_id: a.users.admin.userId, metadata: { thresholds: [60, 100], recipients: 1, spend_alert: true } }]);
  });

  it('refuses people who are not live owners or admins of this workspace', async () => {
    for (const id of [b.users.owner.userId, a.users.agent.userId, '99999999-9999-4999-8999-999999999999'])
      await expect(saveUsageAlertSettings(a.users.admin.context, input({ recipients: [a.users.owner.userId, id] }))).rejects.toMatchObject({ code: 'invalid_recipients' });
    expect(await row(a.accountId)).toBeUndefined();
  });

  it('keeps workspaces apart, and agents from writing or seeing costs', async () => {
    await cost(a.accountId, 'INR', 10);
    await saveUsageAlertSettings(a.users.admin.context, input({ thresholds: [60, 100] }));
    const asB = { ...b.users.admin.context, accountId: b.accountId };
    expect((await loadUsageAlertSettings(asB)).settings.thresholds).toEqual([80, 90, 100]);
    expect(await withTenant(asB, (tx) => tx.$executeRaw`UPDATE workspace_alert_settings SET usage_thresholds='{100}'`)).toBe(0);
    await expect(saveUsageAlertSettings(a.users.agent.context, input())).rejects.toThrow();
    expect((await loadUsageAlertSettings(a.users.agent.context)).spend).toEqual({ currency: null, month_to_date: 0, synced_at: null });
    expect((await row(a.accountId)).usage_thresholds).toEqual([60, 100]);
  });

  it('needs Meta figures for the first amount, and keeps the saved currency through a quiet spell', async () => {
    await expect(saveUsageAlertSettings(a.users.admin.context, input({ spend_alert_amount: 50 }))).rejects.toMatchObject({ code: 'no_cost_data' });
    await cost(a.accountId, 'INR', 10);
    await saveUsageAlertSettings(a.users.admin.context, input({ spend_alert_amount: 50 }));
    await q("UPDATE whatsapp_message_costs SET day = day - 60 WHERE account_id=$1", [a.accountId]);
    const saved = await saveUsageAlertSettings(a.users.admin.context, input({ thresholds: [70, 100], spend_alert_amount: 50 }));
    expect(saved.settings).toMatchObject({ thresholds: [70, 100], spend_alert_currency: 'INR' });
    expect(saved.spend.currency).toBe('INR');
  });

  it('keeps showing and comparing a saved amount in its own currency until it is removed', async () => {
    await cost(a.accountId, 'INR', 10);
    await saveUsageAlertSettings(a.users.admin.context, input({ spend_alert_amount: 50 }));
    await cost(a.accountId, 'USD', 500, 0, '2');
    expect((await loadUsageAlertSettings(a.users.admin.context)).spend).toMatchObject({ currency: 'INR', month_to_date: 10 });
    const changed = await saveUsageAlertSettings(a.users.admin.context, input({ spend_alert_amount: 60 }));
    expect(changed.settings.spend_alert_currency).toBe('INR');
    await saveUsageAlertSettings(a.users.admin.context, input());
    const again = await saveUsageAlertSettings(a.users.admin.context, input({ spend_alert_amount: 60 }));
    expect(again.settings.spend_alert_currency).toBe('USD');
  });

  it('clears the month’s mark only when the amount changes', async () => {
    await cost(a.accountId, 'INR', 10);
    await saveUsageAlertSettings(a.users.admin.context, input({ spend_alert_amount: 50 }));
    await q("UPDATE workspace_alert_settings SET spend_alert_notified_period='2026-12' WHERE account_id=$1", [a.accountId]);
    await saveUsageAlertSettings(a.users.admin.context, input({ thresholds: [100], spend_alert_amount: 50 }));
    expect((await row(a.accountId)).period).toBe('2026-12');
    await saveUsageAlertSettings(a.users.admin.context, input({ spend_alert_amount: 60 }));
    expect((await row(a.accountId)).period).toBeNull();
    // A new amount is never compared with the month before it was set.
    const now = usagePeriod();
    const prior = now.endsWith('-01') ? `${Number(now.slice(0, 4)) - 1}-12` : `${now.slice(0, 5)}${String(Number(now.slice(5)) - 1).padStart(2, '0')}`;
    expect((await q('SELECT spend_alert_prior_period AS p FROM workspace_alert_settings WHERE account_id=$1', [a.accountId]))[0].p).toBe(prior);
  });

  it('never overwrites the instant alert list, nor the reverse', async () => {
    await saveAlertSettings(a.users.admin.context, ['flow_failed'], URGENT_ALERT_EVENTS);
    await saveUsageAlertSettings(a.users.admin.context, input({ thresholds: [60, 100], recipients: [a.users.owner.userId] }));
    expect(await loadAlertSettings(a.users.admin.context)).toEqual(['flow_failed']);
    await saveAlertSettings(a.users.admin.context, ['usage_limit'], URGENT_ALERT_EVENTS);
    expect(await row(a.accountId)).toMatchObject({ instant_events: ['usage_limit'], usage_thresholds: [60, 100], usage_recipients: [a.users.owner.userId] });
  });

  it('lets the worker mark the month on its own workspace only', async () => {
    for (const t of [a, b]) await q('INSERT INTO workspace_alert_settings(account_id) VALUES ($1)', [t.accountId]);
    const worker = { accountId: a.accountId, role: 'owner' as const };
    const run = (sql: string) => withTenant(worker, (tx) => tx.$executeRawUnsafe(sql), getWorkerPrisma());
    // Without a WHERE it still reaches its own row only.
    expect(await run("UPDATE workspace_alert_settings SET spend_alert_notified_period='2026-12'")).toBe(1);
    expect((await row(a.accountId)).period).toBe('2026-12');
    expect((await row(b.accountId)).period).toBeNull();
    for (const set of ["usage_thresholds='{100}'", "spend_alert_amount=1, spend_alert_currency='INR'", "usage_recipients=NULL", "instant_events='{}'"])
      await expect(run(`UPDATE workspace_alert_settings SET ${set}`)).rejects.toThrow(/permission denied/i);
    await expect(run(`UPDATE workspace_alert_settings SET account_id='${b.accountId}'`)).rejects.toThrow(/permission denied/i);
  });

  it('checks the stored values', async () => {
    await q('INSERT INTO workspace_alert_settings(account_id) VALUES ($1)', [a.accountId]);
    const set = (sql: string) => q(`UPDATE workspace_alert_settings SET ${sql} WHERE account_id=$1`, [a.accountId]);
    for (const bad of ["usage_thresholds='{80}'", "usage_thresholds='{10,20,30,40,100}'", "usage_thresholds='{NULL,100}'", "usage_thresholds='{9,100}'",
      "usage_thresholds='{}'", "usage_recipients='{}'", "spend_alert_amount=5", "spend_alert_currency='INR'", "spend_alert_amount=0, spend_alert_currency='INR'",
      "spend_alert_amount=5, spend_alert_currency='inr'", "spend_alert_notified_period='2026-13'"])
      await expect(set(bad), bad).rejects.toMatchObject({ code: '23514' });
    await set("usage_thresholds='{10,100}', spend_alert_amount=5, spend_alert_currency='INR', spend_alert_notified_period='2026-12'");

    const alert = (threshold: number) => q(`INSERT INTO usage_alerts(account_id, limit_key, threshold, period, limit_value, used_value)
      VALUES ($1,'segments',$2,'current',10,9)`, [a.accountId, threshold]);
    for (const ok of [80, 90, 100]) await alert(ok);
    for (const bad of [0, 101]) await expect(alert(bad)).rejects.toMatchObject({ code: '23514' });
    expect(await q(`SELECT conname FROM pg_constraint WHERE NOT convalidated AND (conname LIKE 'workspace_alert_settings%' OR conname='usage_alerts_threshold_check')`)).toEqual([]);
  });
});
