// v3.0-d on a real PostgreSQL: available, busy and away; an admin setting a member's status (RLS, audit, tenancy); offline at the end of a shift.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { executeRpc } from '@/lib/repositories/rpc';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { derivePresence } from './presence';
import { readManualStatus, setMemberStatus, writeManualAway, writeManualStatus } from './presence-away';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
interface PresenceRow { status: 'online' | 'away'; manual_away: boolean; manual_busy: boolean; last_seen_at: Date }

describe.skipIf(!fixtureDatabaseUrls())('member status (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const account = () => pair.a.accountId;
  const row = async (userId: string) =>
    (await q<PresenceRow>('SELECT status,manual_away,manual_busy,last_seen_at FROM member_presence WHERE account_id=$1 AND user_id=$2', [account(), userId]))[0];
  const audits = () => q('SELECT user_id::text AS actor,action,resource_id,metadata FROM audit_logs WHERE account_id=$1 AND action=$2 ORDER BY created_at', [account(), 'presence.status_set']);
  const beat = (ctx: TenantContext) => executeRpc('touch_presence', { p_status: 'online' }, ctx, true);
  /** A minute-long shift twelve hours away: off shift now, whatever the zone or time of day. */
  const offShift = async (userId: string) => {
    const [{ day, minute }] = await q<{ day: string; minute: number }>(`SELECT lower(to_char(t,'Dy')) AS day,(extract(hour FROM t)*60+extract(minute FROM t))::int AS minute
      FROM (SELECT (now() AT TIME ZONE 'UTC') + interval '12 hours' AS t) later`);
    const start = Math.min(minute, 1438);
    await q('INSERT INTO agent_shifts(account_id,user_id,weekday,start_minute,end_minute) VALUES($1,$2,$3,$4,$5)', [account(), userId, day, start, start + 1]);
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v30d-status' });
    await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'UTC') ON CONFLICT (account_id) DO UPDATE SET timezone='UTC'", [account()]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
    vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
    await q('DELETE FROM member_presence WHERE account_id=$1', [account()]);
    await q('DELETE FROM agent_shifts WHERE account_id=$1', [account()]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('moves between available, busy and away, never with both flags set', async () => {
    const { context, userId } = pair.a.users.viewer;
    expect(await readManualStatus(context)).toEqual({ status: 'available', on_shift: true });
    for (const [status, flags] of [
      ['busy', { status: 'online', manual_away: false, manual_busy: true }],
      ['away', { status: 'away', manual_away: true, manual_busy: false }],
      ['busy', { status: 'online', manual_away: false, manual_busy: true }],
      ['available', { status: 'online', manual_away: false, manual_busy: false }],
    ] as const) {
      expect(await writeManualStatus(context, status)).toEqual({ status, on_shift: true });
      expect(await row(userId)).toMatchObject(flags);
      expect((await readManualStatus(context)).status).toBe(status);
    }
    // An older tab's Away switch clears Busy.
    await writeManualStatus(context, 'busy');
    await writeManualAway(context, true);
    expect(await row(userId)).toMatchObject({ manual_away: true, manual_busy: false });
    // A heartbeat does not end Busy.
    await writeManualStatus(context, 'busy');
    expect((await beat(context)).error).toBeNull();
    expect(await row(userId)).toMatchObject({ status: 'online', manual_busy: true });
  });

  it("an admin sets a member's status without making them look online, and it is audited", async () => {
    const { admin, agent, owner } = pair.a.users;
    await writeManualStatus(agent.context, 'available');
    await q("UPDATE member_presence SET last_seen_at=now() - interval '3 hours' WHERE account_id=$1 AND user_id=$2", [account(), agent.userId]);
    const before = await row(agent.userId);
    const count = (await audits()).length;
    for (const [status, flags] of [['busy', { manual_away: false, manual_busy: true }], ['away', { status: 'away', manual_away: true, manual_busy: false }],
      ['available', { manual_away: false, manual_busy: false }]] as const) {
      expect(await setMemberStatus(admin.context, agent.userId, status)).toBe(status);
      const after = await row(agent.userId);
      expect(after).toMatchObject(flags);
      expect(after.last_seen_at).toEqual(before.last_seen_at);
    }
    // A member who was never here gets a row that reads as offline.
    await setMemberStatus(owner.context, admin.userId, 'busy');
    const never = await row(admin.userId);
    expect(derivePresence(never.status, never.last_seen_at.toISOString(), Date.now(), never.manual_busy)).toBe('offline');
    const added = (await audits()).slice(count);
    expect(added).toEqual([
      ...['busy', 'away', 'available'].map((status) => ({ actor: admin.userId, action: 'presence.status_set', resource_id: agent.userId, metadata: { status } })),
      { actor: owner.userId, action: 'presence.status_set', resource_id: admin.userId, metadata: { status: 'busy' } },
    ]);
    // Their own change leaves no audit row, by either route.
    await setMemberStatus(admin.context, admin.userId, 'available');
    await writeManualStatus(admin.context, 'busy');
    expect(await audits()).toHaveLength(count + 4);
  });

  it("an agent cannot write another member's row", async () => {
    const { admin, agent, viewer } = pair.a.users;
    await writeManualStatus(admin.context, 'available');
    const changed = await withTenant(agent.context, (tx) =>
      tx.$executeRaw`UPDATE member_presence SET manual_busy=true WHERE account_id=${account()}::uuid AND user_id=${admin.userId}::uuid`);
    expect(changed).toBe(0);
    await expect(setMemberStatus(agent.context, viewer.userId, 'busy')).rejects.toThrow();
    expect(await row(viewer.userId)).toBeUndefined();
    expect(await row(admin.userId)).toMatchObject({ manual_busy: false });
  });

  it("another workspace's admin cannot reach the member", async () => {
    const { agent } = pair.a.users, stranger = pair.b.users.admin;
    await writeManualStatus(agent.context, 'available');
    const before = await row(agent.userId);
    await expect(setMemberStatus(stranger.context, agent.userId, 'away')).rejects.toMatchObject({ code: 'unknown_member' });
    const changed = await withTenant(stranger.context, (tx) => tx.$executeRaw`UPDATE member_presence SET manual_busy=true WHERE user_id=${agent.userId}::uuid`);
    expect(changed).toBe(0);
    expect(await row(agent.userId)).toEqual(before);
    expect(await q('SELECT 1 FROM audit_logs WHERE account_id=$1 AND action=$2', [pair.b.accountId, 'presence.status_set'])).toEqual([]);
  });

  it('outside their shift a member goes offline by themselves, and comes back with the switch off or on shift', async () => {
    const { agent } = pair.a.users;
    await beat(agent.context);
    const old = new Date(Date.now() - 10 * 60_000);
    const age = () => q('UPDATE member_presence SET last_seen_at=$3 WHERE account_id=$1 AND user_id=$2', [account(), agent.userId, old]);
    await offShift(agent.userId);
    await age();
    expect(await beat(agent.context)).toEqual({ data: null, error: null });
    expect((await row(agent.userId)).last_seen_at).toEqual(old);
    // Choosing a status does not bring them back either.
    expect(await writeManualStatus(agent.context, 'busy')).toEqual({ status: 'busy', on_shift: false });
    expect((await row(agent.userId)).last_seen_at).toEqual(old);
    // Nor does the Away switch of an older tab.
    for (const away of [true, false]) expect(await writeManualAway(agent.context, away)).toBe(away);
    expect((await row(agent.userId)).last_seen_at).toEqual(old);

    vi.stubEnv('AGENT_STATUS_V2_ENABLED', '');
    await beat(agent.context);
    expect((await row(agent.userId)).last_seen_at.getTime()).toBeGreaterThan(old.getTime());
    vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
    await q('DELETE FROM agent_shifts WHERE account_id=$1', [account()]);
    await age();
    await beat(agent.context);
    expect((await row(agent.userId)).last_seen_at.getTime()).toBeGreaterThan(old.getTime());
  });
});
