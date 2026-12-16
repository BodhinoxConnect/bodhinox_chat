// v1.3-e on PostgreSQL: the "estimated WhatsApp charges this month" alert, run as the worker: once a month per
// amount, from this workspace's figures in one currency, to the chosen owners and admins.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { runSpendAlert, saveUsageAlertSettings } from './usage-alert-settings';

const databases = fixtureDatabaseUrls();
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const DEC = new Date('2026-12-20T06:00:00Z');
const JAN = new Date('2027-01-05T06:00:00Z');
let waba = 0;
const cost = (accountId: string, day: string, amount: number | null, currency = 'INR') => q(`INSERT INTO whatsapp_message_costs
  (account_id, waba_id, day, category, pricing_type, country, volume, cost, currency) VALUES ($1,$2,$3,'marketing','regular','IN',10,$4,$5)`,
  [accountId, String(++waba), day, amount, currency]);
const settings = (accountId: string, amount: number, recipients: string[] | null = null) => q(`INSERT INTO workspace_alert_settings
  (account_id, spend_alert_amount, spend_alert_currency, usage_recipients) VALUES ($1,$2,'INR',$3)`, [accountId, amount, recipients]);
const alerts = (accountId: string) => q(`SELECT user_id::text AS user_id, type, title, body, link FROM notifications
  WHERE account_id=$1 AND dedupe_key LIKE 'usage-spend:%' ORDER BY created_at, user_id`, [accountId]);
const period = async (accountId: string) => (await q('SELECT spend_alert_notified_period AS p FROM workspace_alert_settings WHERE account_id=$1', [accountId]))[0]?.p;

describe.skipIf(!databases)('estimated WhatsApp charges alert on PostgreSQL (v1.3-e)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'spendalert' })); }, 60000);
  beforeEach(async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
    for (const table of ['notifications', 'workspace_alert_settings', 'whatsapp_message_costs'])
      await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[a.accountId, b.accountId]]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('tells owners and admins once a month, with money totals only', async () => {
    await settings(a.accountId, 1000);
    await cost(a.accountId, '2026-12-01', 600);
    await cost(a.accountId, '2026-12-19', 634.5);
    await cost(a.accountId, '2026-12-19', null);
    expect(await runSpendAlert(a.accountId, DEC)).toBe(true);
    const first = await alerts(a.accountId);
    expect(first.map((n) => n.user_id).sort()).toEqual([a.users.owner.userId, a.users.admin.userId].sort());
    expect(first[0]).toMatchObject({ type: 'billing', title: 'Estimated WhatsApp charges passed ₹1,000', link: '/settings?tab=plan' });
    expect(first[0].body).toContain('about ₹1,234.50');
    expect(await runSpendAlert(a.accountId, DEC)).toBe(false);
    expect(await alerts(a.accountId)).toHaveLength(2);

    // The next month counts from zero, then alerts again.
    expect(await runSpendAlert(a.accountId, JAN)).toBe(false);
    await cost(a.accountId, '2027-01-04', 1000);
    expect(await runSpendAlert(a.accountId, JAN)).toBe(true);
    expect(await alerts(a.accountId)).toHaveLength(4);
  });

  it('checks the month before on the first two days of a month, India time, each month once and apart', async () => {
    const JAN1 = new Date('2026-12-31T19:00:00Z'), JAN2 = new Date('2027-01-02T06:00:00Z'), JAN3 = new Date('2027-01-02T19:00:00Z');
    await settings(a.accountId, 1000);
    await cost(a.accountId, '2026-12-31', 1000);
    // January passes its own amount on day one: both months are told, and neither again.
    await cost(a.accountId, '2027-01-01', 2000);
    expect(await runSpendAlert(a.accountId, JAN1)).toBe(true);
    const bodies = async () => (await alerts(a.accountId)).map((n) => n.body as string);
    expect((await bodies()).filter((body) => body.includes('₹1,000') && body.includes('for last month'))).toHaveLength(2);
    expect((await bodies()).filter((body) => body.includes('₹2,000') && body.includes('so far this month'))).toHaveLength(2);
    expect(await runSpendAlert(a.accountId, JAN2)).toBe(false);
    expect(await alerts(a.accountId)).toHaveLength(4);

    // Told in December already: January's own mark does not make it say December again.
    await cost(b.accountId, '2026-12-19', 1000);
    await settings(b.accountId, 1000);
    expect(await runSpendAlert(b.accountId, DEC)).toBe(true);
    await cost(b.accountId, '2027-01-01', 1000);
    expect(await runSpendAlert(b.accountId, JAN1)).toBe(true);
    expect(await runSpendAlert(b.accountId, JAN2)).toBe(false);
    expect(await alerts(b.accountId)).toHaveLength(4);

    // From the third day the month before is closed.
    await q('DELETE FROM whatsapp_message_costs WHERE account_id=$1 AND day >= $2', [a.accountId, '2027-01-01']);
    await q('UPDATE workspace_alert_settings SET spend_alert_notified_period=NULL, spend_alert_prior_period=NULL WHERE account_id=$1', [a.accountId]);
    expect(await runSpendAlert(a.accountId, JAN3)).toBe(false);
  });

  it('alerts once when two runs race', async () => {
    await settings(a.accountId, 100);
    await cost(a.accountId, '2026-12-02', 100);
    const results = await Promise.all([runSpendAlert(a.accountId, DEC), runSpendAlert(a.accountId, DEC)]);
    expect(results.sort()).toEqual([false, true]);
    expect(await alerts(a.accountId)).toHaveLength(2);
  });

  it('counts this workspace, this currency and this month only', async () => {
    await settings(a.accountId, 100);
    await cost(a.accountId, '2026-12-02', 99.99);
    await cost(a.accountId, '2026-12-02', 500, 'USD');
    await cost(a.accountId, '2026-11-30', 500);
    await cost(a.accountId, '2027-01-01', 500);
    await cost(b.accountId, '2026-12-02', 500);
    expect(await runSpendAlert(a.accountId, DEC)).toBe(false);
    expect(await period(a.accountId)).toBeNull();
    expect(await alerts(a.accountId)).toEqual([]);
  });

  it('tells the chosen people only', async () => {
    await settings(a.accountId, 100, [a.users.owner.userId, a.users.agent.userId]);
    await cost(a.accountId, '2026-12-02', 100);
    expect(await runSpendAlert(a.accountId, DEC)).toBe(true);
    expect((await alerts(a.accountId)).map((n) => n.user_id)).toEqual([a.users.owner.userId]);
  });

  it('alerts again in the same month for a changed amount', async () => {
    await settings(a.accountId, 100);
    await cost(a.accountId, '2026-12-02', 300);
    // Saving reads the last 35 days, so the currency also needs a charge near today.
    await q(`INSERT INTO whatsapp_message_costs(account_id, waba_id, day, category, pricing_type, country, volume, cost, currency)
      VALUES ($1,'777',(now() AT TIME ZONE 'UTC')::date,'utility','regular','IN',1,0.01,'INR')`, [a.accountId]);
    expect(await runSpendAlert(a.accountId, DEC)).toBe(true);
    await saveUsageAlertSettings(a.users.admin.context, { thresholds: [80, 100], recipients: null, spend_alert_amount: 200 });
    expect(await period(a.accountId)).toBeNull();
    expect(await runSpendAlert(a.accountId, DEC)).toBe(true);
    expect((await alerts(a.accountId)).map((n) => n.title).filter((t) => t.includes('₹200'))).toHaveLength(2);
  });

  it('does nothing without settings, without an amount or with the switch off', async () => {
    await cost(a.accountId, '2026-12-02', 300);
    expect(await runSpendAlert(a.accountId, DEC)).toBe(false);
    await q('INSERT INTO workspace_alert_settings(account_id) VALUES ($1)', [a.accountId]);
    expect(await runSpendAlert(a.accountId, DEC)).toBe(false);
    await q("UPDATE workspace_alert_settings SET spend_alert_amount=1, spend_alert_currency='INR' WHERE account_id=$1", [a.accountId]);
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', '');
    expect(await runSpendAlert(a.accountId, DEC)).toBe(false);
    expect(await period(a.accountId)).toBeNull();
    expect(await alerts(a.accountId)).toEqual([]);
  });
});
