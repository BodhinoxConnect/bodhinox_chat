// The Sales report (backlog 319) on PostgreSQL as the app role: the figures are the board's for the same deals, each
// person sees what they may, days begin in the workspace's time zone, and stages come from the real move events.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Prisma } from '@prisma/client';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dealStageMoves } from '@/lib/events/store';
import { loadBoard, type BoardFilters } from '@/lib/pipelines/board';
import { summarizeOverview } from '@/lib/pipelines/board-summary';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { setRouteHeader } from '@/lib/auth/route-header';
import { runAnalytics } from './queries';
import { addDays, localDay, localMidnight, parseRange } from './range';
import { salesReport, type SalesReport } from './sales';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const ZONE = 'Asia/Kolkata';
const HOUR = 3_600_000;
const today = localDay(new Date(), ZONE);
const day = (n: number) => addDays(today, n);
/** `hours` after local midnight of the day `n` days from today. */
const at = (n: number, hours = 12) => new Date(localMidnight(day(n), ZONE).getTime() + hours * HOUR);
const range = (from: number, to: number) => parseRange({ preset: 'custom', from: day(from), to: day(to) }, ZONE);

describe.skipIf(!fixtureDatabaseUrls())('sales report on PostgreSQL', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let first = '', second = '', third = '', pipeline = '';
  const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
  const profile = async (user: FixtureUser) => (await q<{ id: string }>('SELECT id FROM profiles WHERE user_id=$1', [user.userId]))[0].id;

  /** Without triggers: closed_at is otherwise always the moment of the insert. */
  async function deal(input: { stage?: string; owner?: string | null; status?: string; value?: number; currency?: string | null; created?: Date; closed?: Date | null; pipeline?: string; account?: string; user?: string; contact?: string }) {
    const id = randomUUID(), client = await fixtureOwnerPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(`INSERT INTO deals(id,account_id,user_id,pipeline_id,stage_id,title,value,currency,status,assigned_to,created_at,closed_at,contact_id)
        VALUES($1,$2,$3,$4,$5,'Secret title',$6,$7,$8,$9,$10,$11,$12)`, [id, input.account ?? a.accountId, input.user ?? a.users.owner.userId, input.pipeline ?? pipeline, input.stage ?? first,
        input.value ?? 0, input.currency === undefined ? 'INR' : input.currency, input.status ?? 'open', input.owner ?? null, input.created ?? at(-5), input.closed ?? null,
        input.contact ?? (input.account === b.accountId ? b : a).ids.contacts]);
      await client.query('COMMIT');
    } finally { client.release(); }
    return id;
  }
  /** A real move (the trigger writes the event), then dated. */
  async function move(id: string, stage: string, when: Date) {
    await q('UPDATE deals SET stage_id=$2 WHERE id=$1', [id, stage]);
    await q(`UPDATE domain_events SET occurred_at=$2 WHERE id=(SELECT id FROM domain_events WHERE subject_id=$1 AND type='deal.stage_changed' ORDER BY occurred_at DESC LIMIT 1)`, [id, when]);
  }
  const report = (user: FixtureUser, from = -10, to = 0, pipelineId: string | null = pipeline, limits?: { deals: number; moves: number }) =>
    runAnalytics(user.context, (tx) => salesReport(tx, { accountId: user.context.accountId, userId: user.userId, role: user.role, range: range(from, to), pipelineId }, limits));
  const board = async (user: FixtureUser, owner = 'all') =>
    summarizeOverview((await loadBoard(user.context, pipeline, { view: 'open', owner, q: '' } satisfies BoardFilters)).overview);
  const stage = (r: SalesReport, key: string) => r.stages.find((s) => s.key === key);

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'sales-report' }));
    await q(`INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET timezone=$2`, [a.accountId, ZONE]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('SALES_REPORTS_ENABLED', 'true');
    pipeline = (await q<{ id: string }>("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Sales') RETURNING id", [a.accountId, a.users.owner.userId]))[0].id;
    [first, second, third] = await Promise.all(['New', 'Offer', 'Deal'].map(async (name, i) =>
      (await q<{ id: string }>('INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1,$2,$3,$4) RETURNING id', [a.accountId, pipeline, name, i]))[0].id));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await cleanupTenants([a?.accountId, b?.accountId].filter(Boolean));
    await closeFixture();
    await disconnectDatabases();
  });

  it('agrees with the board: everybody, one person, unassigned, two currencies, an empty currency and a member who left', async () => {
    const agent = await profile(a.users.agent), admin = await profile(a.users.admin);
    // Someone who left: the deal still names their profile, which the app role can no longer read.
    const [gone] = await q<{ id: string }>("INSERT INTO auth_users(email,full_name,password_hash) VALUES($1,'Left Person','x') RETURNING id", [`${randomUUID()}@example.invalid`]);
    const [former] = await q<{ id: string }>("INSERT INTO profiles(user_id,email,full_name,account_id,account_role) VALUES($1,'left@example.invalid','Left Person',$2,'agent') RETURNING id", [gone.id, a.accountId]);
    const won = { status: 'won', closed: at(-2) }, lost = { status: 'lost', closed: at(-2) };
    await deal({ ...won, owner: agent, value: 100.25 });
    await deal({ ...won, owner: agent, value: 50, currency: 'USD' });
    await deal({ ...lost, owner: agent, value: 999 });
    await deal({ ...won, owner: admin, value: 10, currency: null });
    await deal({ ...won, owner: former.id, value: 7 });
    await deal({ ...won, value: 3 });
    await deal({ ...lost, value: 4 });
    await deal({ owner: agent, value: 5000 });

    const r = await report(a.users.owner);
    const whole = await board(a.users.owner);
    expect(r.closed).toEqual({ won: whole.wonCount, lost: whole.lostCount, value: whole.won, winRate: whole.winRate });
    expect(r.closed.value).toEqual([{ currency: 'INR', count: 3, total: 110.25 }, { currency: 'USD', count: 2, total: 60 }]);
    for (const [key, owner] of [[agent, agent], [admin, admin], ['unassigned', 'none'], ['former', former.id]]) {
      const own = await board(a.users.owner, owner);
      expect(r.people.find((p) => p.key === key), key).toMatchObject({ won: own.wonCount, lost: own.lostCount, value: own.won, winRate: own.winRate });
    }
    // The lines add up to the total, nobody twice.
    expect(r.people).toHaveLength(4);
    expect(r.people.reduce((n, p) => n + p.won, 0)).toBe(r.closed.won);
    expect(JSON.stringify(r)).not.toMatch(/Left Person|Secret title/);

    // Not an admin: their own lines only, equal to the board filtered by them.
    const mine = await report(a.users.agent), ownBoard = await board(a.users.agent, agent);
    expect(mine.scope).toBe('own');
    expect(mine.people.map((p) => p.key)).toEqual([agent]);
    expect(mine.closed).toEqual({ won: ownBoard.wonCount, lost: ownBoard.lostCount, value: ownBoard.won, winRate: ownBoard.winRate });
    expect(await report(a.users.viewer)).toMatchObject({ people: [], closed: { won: 0, lost: 0, value: [], winRate: null }, created: 8 });
  });

  it('begins and ends days in the workspace time zone, for closing and for creation', async () => {
    const minute = 1 / 60;
    await deal({ status: 'won', value: 1, created: at(-9), closed: at(-3, -minute) });
    await deal({ status: 'won', value: 10, created: at(-9), closed: at(-3, 0) });
    await deal({ status: 'won', value: 100, created: at(-9), closed: at(-2, -minute) });
    await deal({ status: 'won', value: 1000, created: at(-9), closed: at(-2, 0) });
    await deal({ created: at(-3, -minute) });
    await deal({ created: at(-3, 0) });
    const r = await report(a.users.owner, -3, -3);
    expect(r.closed.value).toEqual([{ currency: 'INR', count: 2, total: 110 }]);
    expect(r.created).toBe(1);
  });

  it('reads jumps, returns and a deleted stage from the recorded moves', async () => {
    const temp = (await q<{ id: string }>("INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1,$2,'Temp',9) RETURNING id", [a.accountId, pipeline]))[0].id;
    const jump = await deal({ created: at(-5, 0) });
    await move(jump, third, at(-5, 2));
    const back = await deal({ created: at(-5, 0) });
    await move(back, second, at(-5, 1));
    await move(back, first, at(-5, 4));
    await move(back, second, at(-5, 9));
    const viaTemp = await deal({ created: at(-5, 0), stage: temp });
    await move(viaTemp, second, at(-5, 8));
    await q('DELETE FROM pipeline_stages WHERE id=$1', [temp]);
    await deal({ created: at(-5, 0), status: 'won', closed: at(-4) });

    const r = await report(a.users.viewer);
    expect(r).toMatchObject({ created: 4, unknown: 0 });
    expect(stage(r, first)).toEqual({ key: first, name: 'New', reached: 3, moved: 2, medianSeconds: (2 + 6) / 2 * 3600, open: 0, closed: 1 });
    expect(stage(r, second)).toMatchObject({ reached: 2, moved: 0, medianSeconds: null, open: 2 });
    expect(stage(r, third)).toMatchObject({ reached: 1, open: 1 });
    expect(stage(r, 'deleted')).toMatchObject({ name: null, reached: 1, moved: 1, medianSeconds: 8 * 3600 });
  });

  it('counts a deal older than its events as not known', async () => {
    const old = await deal({ created: new Date('2026-06-01T00:00:00Z') });
    await move(old, second, at(-3));
    const r = await runAnalytics(a.users.owner.context, (tx) => salesReport(tx, { accountId: a.accountId, userId: a.users.owner.userId, role: 'owner', pipelineId: pipeline,
      range: parseRange({ preset: 'custom', from: '2026-06-01', to: '2026-06-02' }, ZONE) }));
    expect(r).toMatchObject({ created: 1, unknown: 1 });
    expect(r.stages.every((s) => s.reached === 0)).toBe(true);
  });

  it('counts the leads of an erased contact as not known, not as never moved', async () => {
    const [{ id: contact }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'To erase') RETURNING id",
      [a.accountId, a.users.owner.userId, `1555${String(Date.now()).slice(-7)}`]);
    const id = await deal({ contact });
    await move(id, second, at(-4));
    await move(id, third, at(-3));
    const reached = (r: SalesReport) => [first, second, third].map((key) => stage(r, key)?.reached);
    const before = await report(a.users.owner);
    expect([before.created, before.unknown, reached(before)]).toEqual([1, 0, [1, 1, 1]]);
    expect(await runContactErasure(a.accountId, { contactId: contact, requestedBy: a.users.owner.userId })).not.toBeNull();
    const after = await report(a.users.owner);
    expect([after.created, after.unknown, reached(after)]).toEqual([1, 1, [0, 0, 0]]);
  });

  it('asks for a shorter time above the limits instead of cutting off', async () => {
    const id = await deal({});
    await deal({});
    await move(id, second, at(-4));
    await move(id, third, at(-3));
    await expect(report(a.users.owner, -10, 0, pipeline, { deals: 1, moves: 9 })).rejects.toMatchObject({ code: 'range_too_long', details: { pipelineId: pipeline, pipelines: expect.arrayContaining([{ id: pipeline, name: 'Sales' }]) } });
    await expect(report(a.users.owner, -10, 0, pipeline, { deals: 9, moves: 1 })).rejects.toMatchObject({ code: 'range_too_long' });
    expect((await report(a.users.owner, -10, 0, pipeline, { deals: 2, moves: 2 })).created).toBe(2);
  });

  it('answers per workspace, role and custom role through the route', async () => {
    const theirs = await deal({ account: b.accountId, user: b.users.owner.userId, pipeline: b.ids.pipelines, stage: b.ids.pipeline_stages, status: 'won', value: 77, closed: at(-2) });
    const { GET } = await import('@/app/api/analytics/sales/route');
    const get = async (user: FixtureUser, query = '') => {
      const request = await signedRequest(user, 'GET', `/api/analytics/sales?preset=30d${query}`);
      setRouteHeader(request.headers, new URL(request.url).pathname);
      const response = await callRoute(GET as Parameters<typeof callRoute>[0], request);
      return { status: response.status, body: await response.json() };
    };
    const own = await get(b.users.owner);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.sales).toMatchObject({ pipelineId: b.ids.pipelines, scope: 'all', closed: { won: 1 } });
    const other = await get(a.users.owner);
    for (const id of [theirs, b.ids.pipelines, b.ids.pipeline_stages]) expect(JSON.stringify(other.body)).not.toContain(id);
    expect((await get(a.users.owner, `&pipeline=${b.ids.pipelines}`)).status).toBe(404);
    expect((await get(a.users.owner, '&pipeline=x')).status).toBe(400);
    expect((await get(a.users.viewer)).body.sales.scope).toBe('own');

    const member = a.users.agent;
    try {
      for (const [access, status, scope] of [
        [{ reports: 'admin', deals: 'none' }, 403, undefined], [{ reports: 'none', deals: 'admin' }, 403, undefined],
        // Everybody's figures need Manage in both.
        [{ reports: 'admin', deals: 'viewer' }, 200, 'own'], [{ reports: 'viewer', deals: 'admin' }, 200, 'own'], [{ reports: 'admin', deals: 'admin' }, 200, 'all'],
      ] as const) {
        await setCustomRole(member, { base: 'admin', access });
        const answer = await get(member);
        expect([answer.status, answer.body.sales?.scope], JSON.stringify(access)).toEqual([status, scope]);
      }
    } finally {
      await setCustomRole(member, null);
    }
  });

  it('finds the moves by deal, not by reading all events, in a large workspace', async () => {
    const n = 20_000;
    await q(`WITH d AS (INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,title,created_at,contact_id) SELECT $1,$2,$3,$4,'Load',$5::timestamptz,$7::uuid FROM generate_series(1,$6::int) RETURNING id)
      INSERT INTO domain_events(account_id,type,subject_kind,subject_id,data,occurred_at)
      SELECT $1,'deal.stage_changed','deal',d.id,jsonb_build_object('from_stage_id',$4::text,'to_stage_id',$4::text),$5::timestamptz + interval '1 hour' FROM d, generate_series(1,3)`,
    [a.accountId, a.users.owner.userId, pipeline, first, at(-5), n, a.ids.contacts]);
    // The rest of the feed: other kinds of the same workspace.
    await q(`INSERT INTO domain_events(account_id,type,subject_kind,subject_id,data,occurred_at)
      SELECT $1,'order.created','order',gen_random_uuid(),'{}',now() - (i % 300) * interval '1 day' FROM generate_series(1,200000) i`, [a.accountId]);
    await q('ANALYZE deals'); await q('ANALYZE domain_events');
    const r = await report(a.users.owner);
    expect(r).toMatchObject({ created: n, unknown: 0 });

    const ids = (await q<{ id: string }>("SELECT id FROM deals WHERE pipeline_id=$1 LIMIT 500", [pipeline])).map((row) => row.id);
    let plan = '';
    await withTenant(a.users.owner.context, async (tx) => {
      const [who] = await tx.$queryRaw<{ bypass: boolean }[]>`SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname=current_user`;
      expect(who.bypass).toBe(false);
      const explaining = { $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        plan = JSON.stringify(await tx.$queryRaw(Prisma.sql([`EXPLAIN (FORMAT JSON) ${strings[0]}`, ...strings.slice(1)], ...values)));
        return [];
      } } as unknown as TenantTransaction;
      await dealStageMoves(explaining, a.accountId, ids, 1000);
    });
    expect(plan).toContain('domain_events_subject_idx');
    expect(plan).toMatch(/"Index Cond":"[^"]*subject_id = ANY/);
    expect(plan).not.toContain('Seq Scan');
  });
});
