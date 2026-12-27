/// <reference types="vite/client" />
// Recording when members are online, away or busy (backlog 315) on PostgreSQL: what the triggers write for heartbeats, gaps, two
// devices, shifts and an admin's change; that they never stop a heartbeat; who may turn it on, read and delete; and the report.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { availabilityReport } from '@/lib/analytics/availability';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases, getAuthPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { executeRpc } from '@/lib/repositories/rpc';
import {
  cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { setMemberStatus, writeManualAway, writeManualStatus } from './presence-away';
import { deletePresenceLines, readPresenceRecording, setPresenceRecording } from './presence-recording';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

const OWN = '/api/presence/recording?own=1';
interface Line { status: string; started_at: Date; ended_at: Date | null }
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
/** As stored, without the triggers: time passes only in tests like this. */
const quiet = async (sql: string, values: unknown[]) => {
  const client = await fixtureOwnerPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(sql, values);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
};

describe.skipIf(!fixtureDatabaseUrls())('recording availability (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let A = '', B = '';
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  const beat = async (ctx: TenantContext, status = 'online') => {
    const { error } = await executeRpc('touch_presence', { p_status: status }, ctx, true);
    expect(error).toBeNull();
  };
  const lines = (user: FixtureUser) => q<Line>(`SELECT status,started_at,ended_at FROM member_presence_spans WHERE account_id=$1 AND user_id=$2 ORDER BY started_at, ended_at`,
    [user.context.accountId, user.userId]);
  const lastSeen = async (user: FixtureUser) =>
    (await q<{ last_seen_at: Date }>('SELECT last_seen_at FROM member_presence WHERE account_id=$1 AND user_id=$2', [user.context.accountId, user.userId]))[0].last_seen_at;
  /** The person's line began, and their last report came, this many minutes earlier than now stored. */
  const earlier = async (user: FixtureUser, minutes: number) => {
    await quiet('UPDATE member_presence SET last_seen_at=last_seen_at - $3 * interval \'1 minute\' WHERE account_id=$1 AND user_id=$2', [user.context.accountId, user.userId, minutes]);
    await quiet(`UPDATE member_presence_spans SET started_at=started_at - $3 * interval '1 minute', ended_at=ended_at - $3 * interval '1 minute'
      WHERE account_id=$1 AND user_id=$2`, [user.context.accountId, user.userId, minutes]);
  };
  const line = (user: FixtureUser, status: string, from: string, to: string | null) =>
    q('INSERT INTO member_presence_spans(account_id,user_id,status,started_at,ended_at) VALUES($1,$2,$3,$4,$5)', [user.context.accountId, user.userId, status, from, to]);
  /** Off shift now, whatever the zone or time of day. */
  const offShift = async (user: FixtureUser) => {
    const [{ day, minute }] = await q<{ day: string; minute: number }>(`SELECT lower(to_char(t,'Dy')) AS day,(extract(hour FROM t)*60+extract(minute FROM t))::int AS minute
      FROM (SELECT (now() AT TIME ZONE 'UTC') + interval '12 hours' AS t) later`);
    const start = Math.min(minute, 1438);
    await q('INSERT INTO agent_shifts(account_id,user_id,weekday,start_minute,end_minute) VALUES($1,$2,$3,$4,$5)', [A, user.userId, day, start, start + 1]);
  };
  const call = async (user: FixtureUser, method: 'GET' | 'PUT' | 'DELETE', body?: unknown, path = '/api/presence/recording') => {
    const route = await import('@/app/api/presence/recording/route');
    const request = await signedRequest(user, method, path, body);
    const { callRoute } = await import('@/test/tenancy/request-scope');
    const { setRouteHeader } = await import('@/lib/auth/route-header');
    setRouteHeader(request.headers, '/api/presence/recording'); // as the proxy does: which area a custom role is asked for
    const response = await callRoute(route[method], request);
    return { status: response.status, body: await response.json() };
  };
  const report = async (user: FixtureUser, query = 'preset=30d') => {
    const { GET } = await import('@/app/api/analytics/availability/route');
    const response = await GET(await signedRequest(user, 'GET', `/api/analytics/availability?${query}`));
    return { status: response.status, body: await response.json() };
  };

  beforeAll(async () => {
    await ensureFixtureAuthEnv();
    pair = await createTenantPair({ label: 'b315-span' });
    [A, B] = [pair.a.accountId, pair.b.accountId];
    ({ owner, admin, agent, viewer } = pair.a.users);
    for (const id of [A, B])
      await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'UTC') ON CONFLICT (account_id) DO UPDATE SET timezone='UTC'", [id]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('TEAM_REPORTS_ENABLED', 'true');
    for (const table of ['member_presence', 'member_presence_spans', 'presence_recording', 'agent_shifts', 'audit_logs'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([A, B]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('what is written', () => {
    it('writes nothing while recording is off, in this workspace or another', async () => {
      await setPresenceRecording(pair.b.users.admin.context, true);
      await beat(agent.context);
      await earlier(agent, 10);
      await beat(agent.context);
      await writeManualStatus(agent.context, 'busy');
      await setMemberStatus(admin.context, agent.userId, 'away');
      expect(await q('SELECT 1 FROM member_presence_spans WHERE account_id=ANY($1::uuid[])', [[A, B]])).toEqual([]);
    });

    it('writes one line for 100 heartbeats, also from two devices of which one is in the background', async () => {
      await setPresenceRecording(admin.context, true);
      for (let i = 0; i < 100; i++) await beat(agent.context, i % 2 ? 'away' : 'online');
      expect(await lines(agent)).toEqual([{ status: 'online', started_at: expect.any(Date), ended_at: null }]);
    });

    it('keeps a normal heartbeat out of the function: the trigger is not even called', async () => {
      await setPresenceRecording(admin.context, true);
      await beat(agent.context);
      const fired = async (set: string) => {
        const client = await fixtureOwnerPool().connect();
        try {
          await client.query('BEGIN');
          const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) UPDATE member_presence SET ${set} WHERE account_id=$1 AND user_id=$2`, [A, agent.userId]);
          return (rows[0]['QUERY PLAN'][0].Triggers as { 'Trigger Name': string }[]).some((t) => t['Trigger Name'] === 'member_presence_span_update');
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }
      };
      expect(await fired("last_seen_at=last_seen_at + interval '30 seconds', status='away'")).toBe(false);
      expect(await fired("last_seen_at=last_seen_at + interval '76 seconds'")).toBe(true);
      expect(await fired('manual_busy=true')).toBe(true);
    });

    it('ends the line at the last report after a gap, and starts a new one', async () => {
      await setPresenceRecording(admin.context, true);
      await beat(agent.context);
      await earlier(agent, 60);
      await quiet("UPDATE member_presence SET last_seen_at=last_seen_at + interval '20 minutes' WHERE account_id=$1 AND user_id=$2", [A, agent.userId]);
      const last = await lastSeen(agent);
      await beat(agent.context);
      const [first, second, ...rest] = await lines(agent);
      expect(rest).toEqual([]);
      expect(first.ended_at).toEqual(last);
      expect(first.ended_at!.getTime() - first.started_at.getTime()).toBeGreaterThan(19 * 60_000);
      expect(second).toMatchObject({ status: 'online', ended_at: null });
      expect(Date.now() - second.started_at.getTime()).toBeLessThan(60_000);
    });

    it('follows Away and Busy without overlap, by the person and by an admin', async () => {
      vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
      await setPresenceRecording(admin.context, true);
      await beat(agent.context);
      await writeManualStatus(agent.context, 'busy');
      await beat(agent.context);
      await writeManualStatus(agent.context, 'busy');
      await setMemberStatus(admin.context, agent.userId, 'away');
      await beat(agent.context);
      await writeManualAway(agent.context, false);
      const all = await lines(agent);
      expect(all.map((l) => l.status)).toEqual(['online', 'busy', 'away', 'online']);
      all.forEach((l, i) => { if (i) expect(l.started_at).toEqual(all[i - 1].ended_at); });
      expect(all.at(-1)!.ended_at).toBeNull();
    });

    it('does not count somebody who is not here, whatever an admin sets for them', async () => {
      await setPresenceRecording(admin.context, true);
      await setMemberStatus(admin.context, viewer.userId, 'busy'); // never here: 1970
      expect(await lines(viewer)).toEqual([]);
      await beat(agent.context);
      await earlier(agent, 10);
      const last = await lastSeen(agent);
      await setMemberStatus(admin.context, agent.userId, 'away'); // closed the laptop ten minutes ago
      expect(await lines(agent)).toEqual([{ status: 'online', started_at: expect.any(Date), ended_at: expect.any(Date) }]);
      expect((await lines(agent))[0].ended_at!.getTime()).toBeGreaterThanOrEqual(last.getTime());
      expect((await lines(agent))[0].ended_at!.getTime()).toBeLessThan(last.getTime() + 60_000);
    });

    it('reads the end of a shift as offline: 1970 is no long line, and a tab left open adds nothing', async () => {
      vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
      vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
      await setPresenceRecording(admin.context, true);
      await beat(agent.context);
      await offShift(agent);
      await beat(agent.context); // accepted, not written
      await earlier(agent, 5);
      const last = await lastSeen(agent);
      await writeManualStatus(agent.context, 'away');
      const ended = (await lines(agent))[0].ended_at!;
      expect(ended.getTime() - last.getTime()).toBeLessThan(60_000);
      // Their first row ever, made outside the shift.
      await offShift(viewer);
      await writeManualStatus(viewer.context, 'available');
      expect((await lastSeen(viewer)).getTime()).toBe(0);
      expect(await lines(viewer)).toEqual([]);
      // A last report set back to 1970 while a line is open ends it now.
      await q('DELETE FROM agent_shifts WHERE account_id=$1', [A]);
      await beat(owner.context);
      await q('UPDATE member_presence SET last_seen_at=to_timestamp(0) WHERE account_id=$1 AND user_id=$2', [A, owner.userId]);
      const [only, ...rest] = await lines(owner);
      expect(rest).toEqual([]);
      expect(only.ended_at!.getTime()).toBeGreaterThanOrEqual(only.started_at.getTime());
      expect(Date.now() - only.ended_at!.getTime()).toBeLessThan(60_000);
    });

    it('starts a line for whoever is here when it is turned on, and ends every line when it is turned off', async () => {
      await beat(agent.context);
      await beat(viewer.context);
      await earlier(viewer, 10);
      await beat(pair.b.users.agent.context);
      await setPresenceRecording(admin.context, true);
      expect(await lines(agent)).toEqual([{ status: 'online', started_at: expect.any(Date), ended_at: null }]);
      expect(await lines(viewer)).toEqual([]);
      expect(await lines(pair.b.users.agent)).toEqual([]);
      await beat(agent.context);
      await setPresenceRecording(admin.context, false);
      await beat(agent.context);
      await writeManualAway(agent.context, true);
      expect(await lines(agent)).toEqual([{ status: 'online', started_at: expect.any(Date), ended_at: expect.any(Date) }]);
      const [before] = await lines(agent);
      await setPresenceRecording(admin.context, true);
      expect((await lines(agent)).map((l) => [l.status, l.ended_at !== null])).toEqual([['online', true], ['away', false]]);
      expect((await lines(agent))[0]).toEqual(before);
    });

    /** A report of the agent is under way (not committed) while recording is turned on or off. */
    const atOnce = async (sql: string, enabled: boolean) => {
      const client = await fixtureOwnerPool().connect();
      try {
        await client.query('BEGIN');
        await client.query(sql, [A, agent.userId]);
        const change = setPresenceRecording(admin.context, enabled);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await client.query('COMMIT');
        await change;
      } finally {
        await client.query('ROLLBACK'); // after the COMMIT: nothing
        client.release();
      }
    };
    it('turning it off behind a long transaction does not hold up returning members: nobody was Online while away', async () => {
      await setPresenceRecording(admin.context, true);
      const members = [owner, admin, viewer];
      for (const who of [agent, ...members]) await beat(who.context);
      for (const who of [agent, ...members]) await earlier(who, 17 * 60);
      const client = await fixtureOwnerPool().connect();
      let change: Promise<unknown>;
      try {
        await client.query('BEGIN');
        await client.query('UPDATE member_presence SET last_seen_at=now() WHERE account_id=$1 AND user_id=$2', [A, agent.userId]);
        change = setPresenceRecording(admin.context, false);
        await new Promise((resolve) => setTimeout(resolve, 200));
        const started = Date.now();
        await Promise.all(members.map((who) => beat(who.context)));
        expect(Date.now() - started).toBeLessThan(450); // nobody ran into the half second
        await new Promise((resolve) => setTimeout(resolve, 200));
        await client.query('COMMIT');
        await change;
      } finally {
        await client.query('ROLLBACK'); // after the COMMIT: nothing
        client.release();
      }
      for (const who of [agent, ...members]) for (const l of await lines(who)) {
        expect(l.ended_at).not.toBeNull();
        expect(l.ended_at!.getTime() - l.started_at.getTime()).toBeLessThan(60_000);
      }
    });

    it('gives up cleanly behind a transaction that does not end: 503, nothing changed, and again works', async () => {
      const client = await fixtureOwnerPool().connect();
      try {
        await client.query('BEGIN');
        await client.query(FIRST, [A, agent.userId]);
        const end = setTimeout(() => void client.query('COMMIT'), 10_000); // a change that waits without end must not hang the tests
        const answer = await call(admin, 'PUT', { enabled: true });
        clearTimeout(end);
        expect(answer).toMatchObject({ status: 503, body: { code: 'busy', error: 'Could not save. Try again.' } });
        expect(await q('SELECT 1 FROM presence_recording WHERE account_id=$1', [A])).toEqual([]);
        expect(await q('SELECT 1 FROM audit_logs WHERE account_id=$1', [A])).toEqual([]);
        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK'); // after the COMMIT: nothing
        client.release();
      }
      expect(await lines(agent)).toEqual([]);
      expect((await call(admin, 'PUT', { enabled: true })).status).toBe(200);
      expect(await lines(agent)).toEqual([{ status: 'online', started_at: expect.any(Date), ended_at: null }]);
    });
    const FIRST = "INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',now())";

    it('does not leave a line open when a report and turning off happen at once', async () => {
      await setPresenceRecording(admin.context, true);
      await atOnce(FIRST, false);
      expect(await lines(agent)).toEqual([{ status: 'online', started_at: expect.any(Date), ended_at: expect.any(Date) }]);
    });

    it('does not miss a report under way when it is turned on for the very first time', async () => {
      await atOnce(FIRST, true);
      expect(await lines(agent)).toEqual([{ status: 'online', started_at: expect.any(Date), ended_at: null }]);
    });

    it('sees Away being set while it is turned on for the very first time', async () => {
      await beat(agent.context);
      await atOnce("UPDATE member_presence SET manual_away=true WHERE account_id=$1 AND user_id=$2", true);
      expect(await lines(agent)).toEqual([{ status: 'away', started_at: expect.any(Date), ended_at: null }]);
    });
  });

  describe('a failure in the trigger never stops the heartbeat', () => {
    it('when a line cannot be written', async () => {
      await setPresenceRecording(admin.context, true);
      await q("ALTER TABLE member_presence_spans ADD CONSTRAINT zz_broken CHECK (status <> 'online') NOT VALID");
      try {
        await beat(agent.context);
        expect(Date.now() - (await lastSeen(agent)).getTime()).toBeLessThan(60_000);
        expect(await lines(agent)).toEqual([]);
      } finally {
        await q('ALTER TABLE member_presence_spans DROP CONSTRAINT zz_broken');
      }
    });

    it('when the table is locked: it waits half a second, not longer', async () => {
      await setPresenceRecording(admin.context, true);
      const client = await fixtureOwnerPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('LOCK TABLE member_presence_spans IN ACCESS EXCLUSIVE MODE');
        const started = Date.now();
        await beat(agent.context);
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
      expect(Date.now() - (await lastSeen(agent)).getTime()).toBeLessThan(60_000);
    });
  });

  it('ends the old line even when the new one cannot start: the time away is never Online', async () => {
    await setPresenceRecording(admin.context, true);
    await beat(agent.context);
    await earlier(agent, 17 * 60);
    const last = await lastSeen(agent);
    const client = await fixtureOwnerPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM account_memberships WHERE account_id=$1 AND user_id=$2 FOR UPDATE', [A, agent.userId]);
      const started = Date.now();
      await beat(agent.context);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(Date.now() - (await lastSeen(agent)).getTime()).toBeLessThan(60_000);
    const all = await lines(agent);
    expect(all).toHaveLength(1);
    expect(all[0].ended_at).toEqual(all[0].started_at > last ? all[0].started_at : last);
  });

  it('locks member_presence for a read policy only where its owner needs one', async () => {
    const [{ skipped }] = await q<{ skipped: boolean }>('SELECT rolsuper OR rolbypassrls AS skipped FROM pg_roles WHERE rolname=current_user');
    expect(await q("SELECT 1 FROM pg_policies WHERE tablename='member_presence' AND policyname='presence_spans_owner_read'")).toHaveLength(skipped ? 0 : 1);
  });

  describe('who may do what', () => {
    it('lets no role write a line, and each member read only their own; admins all, never another workspace', async () => {
      await line(agent, 'online', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z');
      await line(viewer, 'online', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z');
      await line(pair.b.users.agent, 'online', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z');
      const seen = async (ctx: TenantContext) => (await withTenant(ctx, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT user_id::text AS id FROM member_presence_spans`)).map((r) => r.id).sort();
      expect(await seen(agent.context)).toEqual([agent.userId]);
      expect(await seen(viewer.context)).toEqual([viewer.userId]);
      for (const who of [owner, admin]) expect(await seen(who.context)).toEqual([agent.userId, viewer.userId].sort());
      const refused = [
        `INSERT INTO member_presence_spans(account_id,user_id,status,started_at) VALUES('${A}','${agent.userId}','online',now())`,
        `UPDATE member_presence_spans SET ended_at=now() WHERE user_id='${agent.userId}'`,
      ];
      for (const sql of refused) {
        await expect(withTenant(owner.context, (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow(/permission denied/);
        await expect(withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$executeRawUnsafe(sql), getWorkerPrisma())).rejects.toThrow(/permission denied/);
        await expect(getAuthPrisma().$executeRawUnsafe(sql)).rejects.toThrow(/permission denied/);
      }
      // A member cannot delete their own line, nor turn recording on or off.
      expect(await withTenant(agent.context, (tx) => tx.$executeRaw`DELETE FROM member_presence_spans`)).toBe(0);
      await expect(withTenant(agent.context, (tx) => tx.$executeRaw`INSERT INTO presence_recording(account_id,enabled) VALUES(${A}::uuid,true)`)).rejects.toThrow(/row-level security/);
      await setPresenceRecording(admin.context, true);
      expect(await withTenant(agent.context, (tx) => tx.$executeRaw`UPDATE presence_recording SET enabled=false`)).toBe(0);
      expect(await withTenant(pair.b.users.owner.context, (tx) => tx.$executeRaw`UPDATE presence_recording SET enabled=false`)).toBe(0);
    });

    it('shows every member the state, lets owners and admins change it, and writes that down', async () => {
      await setCustomRole(viewer, { base: 'admin', access: { reports: 'admin', settings: 'admin', chats: 'none' } });
      try {
        expect(await call(agent, 'GET')).toEqual({ status: 200, body: { recording: null, available: true, canManage: false, hasLines: false } });
        for (const who of [agent, viewer]) {
          expect((await call(who, 'PUT', { enabled: true })).status).toBe(403);
          expect((await call(who, 'DELETE')).status).toBe(403);
        }
        for (const body of [{}, { enabled: 'yes' }, { enabled: true, since: '2020-01-01' }]) expect((await call(admin, 'PUT', body)).status).toBe(400);
        expect(await call(admin, 'PUT', { enabled: true })).toMatchObject({ status: 200, body: { recording: { enabled: true }, canManage: true } });
        await call(admin, 'PUT', { enabled: true }); // already on: nothing changes
        for (const who of [agent, viewer]) expect(await call(who, 'GET')).toMatchObject({ status: 200, body: { recording: { enabled: true }, canManage: false, hasLines: false } });
        expect((await call(pair.b.users.admin, 'GET')).body.recording).toBeNull();
        await line(agent, 'online', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z');
        await line(pair.b.users.agent, 'online', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z');
        expect(await call(owner, 'DELETE')).toMatchObject({ status: 409, body: { code: 'recording_on' } });
        expect((await call(owner, 'PUT', { enabled: false })).body).toMatchObject({ recording: { enabled: false }, hasLines: true });
        expect(await call(owner, 'DELETE')).toEqual({ status: 200, body: { deleted: 1 } });
        expect(await lines(agent)).toEqual([]);
        expect(await lines(pair.b.users.agent)).toHaveLength(1);
        expect(await q('SELECT user_id::text AS who,action FROM audit_logs WHERE account_id=$1 ORDER BY created_at', [A])).toEqual([
          { who: admin.userId, action: 'team.presence_recording_on' }, { who: owner.userId, action: 'team.presence_recording_off' },
          { who: owner.userId, action: 'team.presence_lines_deleted' }]);
      } finally {
        await setCustomRole(viewer, null);
      }
    });

    it('without the switch nobody can turn it on or open the report, but the note, turning off, deleting and the own times go on', async () => {
      await setPresenceRecording(admin.context, true);
      await beat(agent.context);
      vi.stubEnv('TEAM_REPORTS_ENABLED', '');
      const { GET } = await import('@/app/api/analytics/availability/route');
      expect((await GET(new Request('http://x/api'))).status).toBe(404); // before the session
      expect(await call(agent, 'GET', undefined, OWN)).toMatchObject({ status: 200, body: { recording: { enabled: true }, available: false, own: { availability: { days: [{}] } } } });
      expect(await call(admin, 'PUT', { enabled: false })).toMatchObject({ status: 200, body: { recording: { enabled: false }, available: false, hasLines: true } });
      expect((await lines(agent))[0].ended_at).not.toBeNull();
      expect((await call(admin, 'PUT', { enabled: true })).status).toBe(404);
      expect(await withTenant(admin.context, (tx) => readPresenceRecording(tx, A))).toMatchObject({ enabled: false });
      expect(await call(admin, 'DELETE')).toEqual({ status: 200, body: { deleted: 1 } });
      expect((await call(agent, 'GET', undefined, OWN)).body.own).toBeNull();
    });

    it('shows everybody who is recorded everything kept about them, without the Reports area, and nobody else, also after it was turned off', async () => {
      const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
      const own = async (who: FixtureUser, path = OWN) => (await call(who, 'GET', undefined, path)).body.own;
      expect(await own(agent)).toBeNull();
      await setPresenceRecording(admin.context, true);
      await line(agent, 'online', ago(3), ago(2));
      await line(agent, 'busy', ago(24 * 399), ago(24 * 399 - 1)); // the oldest that is kept
      await line(viewer, 'away', ago(30), ago(29));
      const total = (value: { availability: { days: { online: number; away: number; busy: number }[] } }) =>
        value.availability.days.reduce((sum, d) => [sum[0] + d.online, sum[1] + d.away, sum[2] + d.busy], [0, 0, 0]).map(Math.round);
      await setCustomRole(viewer, { base: 'admin', access: { reports: 'none', chats: 'agent' } });
      try {
        expect((await report(viewer)).status).toBe(403);
        expect(total(await own(viewer))).toEqual([0, 3600, 0]);
      } finally {
        await setCustomRole(viewer, null);
      }
      // Whoever they ask for, it is themselves; an admin too.
      expect(total(await own(agent, `${OWN}&member=${viewer.userId}`))).toEqual([3600, 0, 3600]);
      expect((await own(admin)).availability).toMatchObject({ days: [] });
      expect((await call(agent, 'GET')).body).not.toHaveProperty('own');
      await setPresenceRecording(admin.context, false);
      const kept = await own(agent);
      expect(total(kept)).toEqual([3600, 0, 3600]);
      expect(kept.range.startDay).toBe(ago(24 * 399).slice(0, 10));
      expect(kept.availability.days[0].day).toBe(kept.range.startDay);
      expect(await own(admin)).toBeNull(); // others have lines, the admin has none
    });

    it('takes the lines of somebody who leaves with them, and those of a deleted workspace', async () => {
      const id = randomUUID();
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Leaver','x')", [id, `${id}@example.invalid`]);
      try {
        for (const account of [A, B]) {
          await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [account, id]);
          await q("INSERT INTO member_presence_spans(account_id,user_id,status,started_at) VALUES($1,$2,'online',now())", [account, id]);
        }
        expect((await executeRpc('remove_account_member', { p_user_id: id }, owner.context)).error).toBeNull();
        expect(await q('SELECT account_id::text AS a FROM member_presence_spans WHERE user_id=$1', [id])).toEqual([{ a: B }]);
      } finally {
        await q('DELETE FROM account_memberships WHERE user_id=$1', [id]);
        await q('DELETE FROM auth_users WHERE id=$1', [id]);
      }
      const account = randomUUID();
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'gone',$2)", [account, owner.userId]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, owner.userId]);
      await q("INSERT INTO member_presence_spans(account_id,user_id,status,started_at) VALUES($1,$2,'online',now())", [account, owner.userId]);
      await q('DELETE FROM accounts WHERE id=$1', [account]);
      expect(await q('SELECT 1 FROM member_presence_spans WHERE account_id=$1', [account])).toEqual([]);
    });

    it('the clean-up job deletes lines that ended more than 400 days ago, also of somebody who never came back, and nothing else', async () => {
      const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      await line(agent, 'online', ago(402), ago(401));
      await line(agent, 'busy', ago(401), ago(399));
      const seen = (user: FixtureUser, at: string) => quiet("INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',$3)", [A, user.userId, at]);
      // Left open: not here for 401 days, for 399 days, and here now.
      for (const [user, last] of [[viewer, 401], [admin, 399], [owner, 0]] as const) {
        await line(user, 'online', ago(500), null);
        await seen(user, ago(last));
      }
      expect((await runDataRetentionSweep()).presenceSpans).toBeGreaterThanOrEqual(2);
      expect((await lines(agent)).map((l) => l.status)).toEqual(['busy']);
      expect(await lines(viewer)).toEqual([]);
      for (const user of [admin, owner]) expect(await lines(user)).toHaveLength(1);
    });
  });

  describe('the report', () => {
    const at = (reader: FixtureUser, range: ReturnType<typeof parseRange>, member: string | null = null) => withTenant(reader.context, (tx) =>
      availabilityReport(tx, { accountId: A, userId: reader.userId, role: reader.role, range, member }));

    it.each([
      // Half-hour zone; and the days clocks change in New York (23 and 25 hours).
      ['Asia/Kolkata', '2026-11-02', ['2026-11-02', 86_400], ['2026-11-03', 86_400]],
      ['America/New_York', '2026-03-08', ['2026-03-08', 82_800], ['2026-03-09', 86_400]],
      ['America/New_York', '2026-11-01', ['2026-11-01', 90_000], ['2026-11-02', 86_400]],
    ] as const)('cuts a long line at midnight in %s (%s), and the days add up to the total', async (zone, first, one, two) => {
      await quiet('INSERT INTO presence_recording(account_id,enabled,since) VALUES($1,true,$2)', [A, '2026-01-01T00:00:00Z']);
      const range = parseRange({ preset: 'custom', from: first, to: two[0] }, zone, new Date('2026-12-20T12:00:00Z'));
      await line(agent, 'online', new Date(range.from.getTime() - 5 * 3_600_000).toISOString(), new Date(range.to.getTime() + 3_600_000).toISOString());
      const days = (await at(admin, range, agent.userId))!.days!;
      expect(days.map((d) => [d.day, d.online])).toEqual([[...one], [...two]]);
      expect(days[0].first).toBe(range.from.toISOString());
      expect(days[1].last).toBe(range.to.toISOString());
      const person = (await at(admin, range))!.people!.find((p) => p.userId === agent.userId)!;
      expect(person).toMatchObject({ online: one[1] + two[1], away: 0, busy: 0 });
    });

    it('adds up each state per day, with the first and last time; a day without a line is missing, a person without one is not "zero"', async () => {
      await quiet('INSERT INTO presence_recording(account_id,enabled,since) VALUES($1,true,$2)', [A, '2026-11-03T00:00:00Z']);
      await line(agent, 'online', '2026-10-30T09:00:00Z', '2026-10-30T10:00:00Z');
      await line(agent, 'online', '2026-11-04T09:00:00Z', '2026-11-04T10:00:00Z');
      await line(agent, 'busy', '2026-11-04T10:00:00Z', '2026-11-04T10:30:00Z');
      await line(agent, 'away', '2026-11-04T12:00:00Z', '2026-11-04T12:10:00Z');
      await line(agent, 'online', '2026-11-06T08:00:00Z', '2026-11-06T08:00:00Z');
      const range = parseRange({ preset: 'custom', from: '2026-11-01', to: '2026-11-30' }, 'UTC', new Date('2026-12-20T12:00:00Z'));
      const detail = (await at(admin, range, agent.userId))!;
      expect(detail).toMatchObject({ earlier: true, days: [{ day: '2026-11-04', online: 3600, busy: 1800, away: 600, first: '2026-11-04T09:00:00.000Z', last: '2026-11-04T12:10:00.000Z' }] });
      expect(detail.days).toHaveLength(1);
      const people = (await at(admin, range))!.people!;
      expect(people).toHaveLength(4);
      expect(people.find((p) => p.userId === viewer.userId)).toMatchObject({ online: null, away: null, busy: null });
    });

    it('ends an open line at the last report once that is old, and now while the person is here', async () => {
      await setPresenceRecording(admin.context, true);
      await beat(agent.context);
      await earlier(agent, 120);
      await quiet("UPDATE member_presence SET last_seen_at=last_seen_at + interval '30 minutes' WHERE account_id=$1 AND user_id=$2", [A, agent.userId]);
      const seconds = async () => (await at(admin, parseRange({ preset: '7d' }, 'UTC', new Date(Date.now() + 1000))))!.people!.find((p) => p.userId === agent.userId)!.online!;
      expect(Math.abs(await seconds() - 1800)).toBeLessThan(30);
      await quiet('UPDATE member_presence SET last_seen_at=now() WHERE account_id=$1 AND user_id=$2', [A, agent.userId]);
      expect(Math.abs(await seconds() - 7200)).toBeLessThan(30);
    });

    it('gives an admin everybody and a member themselves, also through the route and with custom roles', async () => {
      await setPresenceRecording(admin.context, true);
      for (const who of [admin, agent, pair.b.users.agent]) await beat(who.context);
      const names = async (reader: FixtureUser) => (await report(reader)).body.availability.people.map((p: { userId: string }) => p.userId).sort();
      const team = Object.values(pair.a.users).map((u) => u.userId).sort();
      for (const reader of [owner, admin]) expect(await names(reader)).toEqual(team);
      for (const reader of [agent, viewer]) expect(await names(reader)).toEqual([reader.userId]);
      expect((await report(agent, `preset=7d&member=${agent.userId}`)).body.availability.days).toHaveLength(1);
      for (const [reader, member] of [[agent, admin.userId], [viewer, agent.userId]] as const) expect((await report(reader, `preset=7d&member=${member}`)).status).toBe(404);
      expect((await report(admin, `preset=7d&member=${pair.b.users.agent.userId}`)).body.availability.days).toEqual([]);
      expect((await report(admin, 'preset=7d&member=x')).status).toBe(400);
      try {
        await setCustomRole(agent, { base: 'admin', access: { reports: 'admin', chats: 'agent' } });
        expect(await names(agent)).toEqual(team);
        expect((await report(agent)).body.availability.canManage).toBe(false);
        expect((await report(admin)).body.availability.canManage).toBe(true);
        await setCustomRole(agent, { base: 'admin', access: { reports: 'agent', chats: 'agent' } });
        expect(await names(agent)).toEqual([agent.userId]);
        await setCustomRole(agent, { base: 'admin', access: { reports: 'none', chats: 'agent' } });
        expect((await report(agent)).status).toBe(403);
      } finally {
        await setCustomRole(agent, null);
      }
    });

    it('says nothing about a workspace that never recorded', async () => {
      await beat(agent.context);
      expect((await report(admin)).body.availability).toEqual({ recording: null, earlier: false, people: [], canManage: true });
      expect(await withTenant(admin.context, (tx) => readPresenceRecording(tx, A))).toBeNull();
      expect(await deletePresenceLines(admin.context)).toBe(0);
    });
  });
});
