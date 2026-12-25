// ca1-a: createVoiceLine and the two voice usage counts on PostgreSQL, through the real app and worker roles.
import { randomInt } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { currentUsage } from '@/lib/billing/usage';
import { runUsageAlerts } from '@/lib/billing/usage-alerts';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { createVoiceLine } from './lines';

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const number = () => `9${randomInt(10 ** 11, 10 ** 12)}`;
const override = (t: TenantFixture, features: Record<string, boolean>, limits: Record<string, number>) =>
  q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, $2::jsonb, $3::jsonb, 'voice line test', 'ops@example.invalid')
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features, limits = EXCLUDED.limits`,
  [t.accountId, JSON.stringify(features), JSON.stringify(limits)]);
const lines = (t: TenantFixture) => q<{ id: string }>('SELECT id::text AS id FROM voice_lines WHERE account_id=$1 AND deleted_at IS NULL', [t.accountId]);
const audits = (t: TenantFixture) => q<{ user_id: string; resource_id: string; metadata: unknown }>(
  "SELECT user_id::text AS user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='voice.line.created'", [t.accountId]);

describe.skipIf(!fixtureDatabaseUrls())('AI calling lines on PostgreSQL', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const add = (t: TenantFixture, phoneNumber = number(), sipTrunkId?: string) =>
    createVoiceLine({ accountId: t.accountId, userId: t.users.owner.userId }, { label: ' Front desk ', phoneNumber, sipTrunkId });

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voicelines' })); }, 60_000);
  beforeEach(async () => {
    await q('DELETE FROM voice_lines WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    await override(a, { voice_agent: true }, { voice_lines: 1, voice_minutes_included: 0 });
    await override(b, { voice_agent: true }, { voice_lines: 1, voice_minutes_included: 0 });
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('refuses a workspace without voice_agent, although its missing line limit reads as unlimited', async () => {
    await override(a, {}, {});
    await expect(add(a)).rejects.toBeInstanceOf(PlanLimitError);
    expect(await lines(a)).toEqual([]);
    expect(await audits(a)).toEqual([]);
  });

  it('adds a pending line with one audit row that does not hold the number', async () => {
    const phone = number();
    const { id } = await add(a, phone, 'ST_test');
    expect(await q('SELECT account_id::text, label, phone_number, sip_trunk_id, status FROM voice_lines WHERE id=$1', [id]))
      .toEqual([{ account_id: a.accountId, label: 'Front desk', phone_number: phone, sip_trunk_id: 'ST_test', status: 'pending' }]);
    const [row, ...more] = await audits(a);
    expect(more).toEqual([]);
    expect(row).toEqual({ user_id: a.users.owner.userId, resource_id: id, metadata: { via: 'operator_command', has_trunk: true } });
  });

  it('gives the last place to one of two simultaneous creates; a removed line frees it', async () => {
    const results = await Promise.allSettled([add(a), add(a)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(PlanLimitError);
    expect(await lines(a)).toHaveLength(1);
    await q('UPDATE voice_lines SET deleted_at=now() WHERE account_id=$1', [a.accountId]);
    await add(a);
    expect(await lines(a)).toHaveLength(1);
  });

  it('refuses a number or a trunk that is live in another workspace, and writes nothing', async () => {
    const phone = number();
    await add(a, phone, 'ST_shared');
    const before = (await audits(b)).length;
    await expect(add(b, phone)).rejects.toMatchObject({ code: 'already_in_use', message: 'already_in_use' });
    await expect(add(b, number(), 'ST_shared')).rejects.toMatchObject({ code: 'already_in_use' });
    expect(await lines(b)).toEqual([]);
    expect(await audits(b)).toHaveLength(before);
    await q('UPDATE voice_lines SET deleted_at=now() WHERE account_id=$1', [a.accountId]);
    await add(b, phone, 'ST_shared');
    expect(await lines(b)).toHaveLength(1);
  });

  it('refuses malformed input before it reaches the database', async () => {
    const make = (over: object) => createVoiceLine({ accountId: a.accountId }, { label: 'x', phoneNumber: number(), ...over });
    await expect(make({ label: '  ' })).rejects.toMatchObject({ code: 'invalid_label' });
    await expect(make({ label: 'x'.repeat(81) })).rejects.toMatchObject({ code: 'invalid_label' });
    for (const phoneNumber of ['+919876543210', '0987654321', '1234567', '98765 43210']) {
      await expect(make({ phoneNumber })).rejects.toMatchObject({ code: 'invalid_number' });
    }
    await expect(make({ sipTrunkId: 'a b' })).rejects.toMatchObject({ code: 'invalid_trunk' });
  });

  it('counts answered minutes of this India-time month, rounded up, without test calls, the same in the app and the console', async () => {
    const month = "(date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')";
    const call = (t: TenantFixture, id: string, start: string, seconds: number | null, channel = 'pstn') => q(`
      INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id, max_call_seconds, started_at, answered_at, ended_at, duration_seconds)
      SELECT $1, $2, 'inbound', CASE WHEN $4::int IS NULL THEN 'missed' ELSE 'completed' END, $3, 300, s, CASE WHEN $4::int IS NULL THEN NULL ELSE s END, s, $4
      FROM (SELECT ${start} AS s) x`, [t.accountId, channel, id, seconds]);
    await call(a, 'in_1', month, 61);
    await call(a, 'in_2', 'now()', 60);
    await call(a, 'missed', 'now()', null);
    await call(a, 'test', 'now()', 600, 'web_test');
    await call(a, 'last_month', `${month} - interval '1 second'`, 600);
    await call(b, 'other', 'now()', 600);
    const usage = await withTenant(a.users.viewer.context, (tx) => currentUsage(tx, a.accountId));
    expect(usage.voice_minutes_included).toBe(3); // 121 seconds
    expect(await q("SELECT crm_platform_usage_value($1,'voice_minutes_included')::int AS n", [a.accountId])).toEqual([{ n: 3 }]);
  });

  it('sends no usage alert about a line while the switch is off or the feature is gone', async () => {
    await add(a);
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    await override(a, {}, { voice_lines: 1 });
    expect(await runUsageAlerts(a.accountId)).toEqual([]);
    await override(a, { voice_agent: true }, { voice_lines: 1 });
    expect(await runUsageAlerts(a.accountId)).toEqual(['voice_lines:100']);
  });
});
