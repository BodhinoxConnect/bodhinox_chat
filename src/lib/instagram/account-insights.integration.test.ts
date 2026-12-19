// v2.4-h on a real PostgreSQL: the daily Instagram account insights. Meta is a mocked fetch; everything else is real.
// Proves one row per account and day across reruns, that a failed figure keeps the stored one, tenancy (RLS, the
// report, the composite foreign key), the app role's read-only grant, the switch, and the 400-day retention.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { encrypt } from '@/lib/whatsapp/encryption';
import { runInsightsSync } from './account-insights';
import { accountInsightsReport } from './account-insights-report';
import { asWorker } from './connection';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const asA = { accountId: A, userId: userA, role: 'owner' as const };
const asB = { accountId: B, userId: userB, role: 'owner' as const };
const seed = String(Date.now()).slice(-9);
const env = { INSTAGRAM_ENABLED: 'true', IG_INSIGHTS_ENABLED: 'true' };
const DAY_MS = 86_400_000;
let db: pg.Client;
let igA = '', igB = '', igOff = '';
const fetchMock = vi.fn();
const NOW = Date.now();
const today = new Date(NOW).toISOString().slice(0, 10);
const dayAgo = (n: number) => new Date(Math.floor(NOW / DAY_MS) * DAY_MS - n * DAY_MS).toISOString().slice(0, 10);
const endTime = (day: string) => `${new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)}T08:00:00+0000`;

/** Meta answers; `reach` null makes the series call fail with an unknown error; `onlyCity` refuses age and gender
 * with code 100 and answers city with `cityKey`. */
function meta(options: { followers?: number; reach?: number | null; onlyCity?: boolean; cityKey?: string } = {}) {
  fetchMock.mockImplementation(async (url: string) => {
    const u = new URL(url);
    if (u.searchParams.get('fields') === 'followers_count') return Response.json({ followers_count: options.followers ?? 150, id: '1' });
    if (u.searchParams.get('metric') === 'reach,follower_count') {
      if (options.reach === null) return new Response('oops', { status: 500 });
      return Response.json({ data: [{ name: 'reach', values: [{ value: options.reach ?? 40, end_time: endTime(dayAgo(1)) }] },
        { name: 'follower_count', values: [{ value: 3, end_time: endTime(dayAgo(1)) }] }] });
    }
    const breakdown = u.searchParams.get('breakdown');
    if (options.onlyCity && breakdown !== 'city')
      return Response.json({ error: { code: 100, message: 'not available' } }, { status: 400 });
    if (breakdown === 'city' && options.cityKey)
      return Response.json({ data: [{ name: 'follower_demographics', total_value: { breakdowns: [{ results: [{ dimension_values: [options.cityKey], value: 9 }] }] } }] });
    return Response.json({ data: [{ name: 'follower_demographics', total_value: { breakdowns: [{ results: [{ dimension_values: [breakdown === 'gender' ? 'F' : 'x'], value: 7 }] }] } }] });
  });
}
const rowsOf = async (instagramAccountId: string) =>
  (await db.query(`SELECT to_char(day,'YYYY-MM-DD') AS day, status, followers_total, new_followers, reach, audience
    FROM instagram_insights_daily WHERE instagram_account_id=$1 ORDER BY day`, [instagramAccountId])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram account insights on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Insights test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Insights A',$2),($3,'Insights B',$4)", [A, userA, B, userB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, userA, B, userB]);
    const add = async (account: string, user: string, igUser: string, status = 'active') => (await db.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id,status)
       VALUES($1,$2,'shop',$3,$4,$5,$6) RETURNING id::text AS id`,
      [account, igUser, encrypt('test-only-ig-token'), ['instagram_business_basic'], user, status])).rows[0].id as string;
    igA = await add(A, userA, `86${seed}`);
    igB = await add(B, userB, `87${seed}`);
    igOff = await add(A, userA, `88${seed}`, 'disconnected');
  });
  beforeEach(() => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('leaves nothing and calls nothing with the switch off', async () => {
    vi.stubEnv('IG_INSIGHTS_ENABLED', 'false');
    meta();
    expect(await runInsightsSync(A, NOW)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rowsOf(igA)).toEqual([]);
  });

  it('keeps one row per account and day across reruns; a failed figure keeps the stored one', async () => {
    meta({ followers: 150, reach: 40 });
    expect(await runInsightsSync(A, NOW)).toBe(1);
    await runInsightsSync(A, NOW);
    let rows = await rowsOf(igA);
    expect(rows.map((row) => row.day)).toEqual([dayAgo(1), today]);
    expect(rows[0]).toMatchObject({ status: 'ok', reach: 40, new_followers: 3, followers_total: null });
    expect(rows[1]).toMatchObject({ status: 'ok', followers_total: 150, audience: { age: [{ k: 'x', v: 7 }], gender: [{ k: 'F', v: 7 }], city: [{ k: 'x', v: 7 }] } });
    meta({ followers: 160, reach: null });
    await runInsightsSync(A, NOW);
    rows = await rowsOf(igA);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ reach: 40, new_followers: 3 });
    expect(rows[1]).toMatchObject({ followers_total: 160 });
    // The disconnected account is never fetched.
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes(`88${seed}`))).toBe(true);
    expect(await rowsOf(igOff)).toEqual([]);
  });

  it('merges a rerun where only one breakdown succeeds into the stored audience', async () => {
    meta({ followers: 150 });
    await runInsightsSync(A, NOW);
    meta({ followers: 160, onlyCity: true, cityKey: 'Pune' });
    await runInsightsSync(A, NOW);
    const todayRow = (await rowsOf(igA)).find((row) => row.day === today);
    expect(todayRow).toMatchObject({ followers_total: 160,
      audience: { age: [{ k: 'x', v: 7 }], gender: [{ k: 'F', v: 7 }], city: [{ k: 'Pune', v: 9 }] } });
  });

  it('keeps each workspace to its own rows', async () => {
    // Seeded here, so the test does not depend on the ones before it.
    await db.query(`INSERT INTO instagram_insights_daily(account_id,instagram_account_id,day,followers_total) VALUES($1,$2,$3::date,160)
      ON CONFLICT (account_id, instagram_account_id, day) DO UPDATE SET followers_total=160, status='ok'`, [A, igA, today]);
    const range = parseRange({ preset: '30d' }, 'UTC', new Date(NOW));
    const own = await withTenant(asA, (tx) => accountInsightsReport(tx, A, range, null));
    expect(own).toMatchObject({ account: { id: igA }, status: 'ok', followersNow: 160 });
    const seen = await withTenant(asB, (tx) => tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM instagram_insights_daily WHERE account_id=${A}::uuid`);
    expect(seen[0].n).toBe(0);
    const other = await withTenant(asB, (tx) => accountInsightsReport(tx, B, range, igA));
    expect(other).toMatchObject({ account: null, status: 'none', followersNow: null, series: [], audience: null });
  });

  it('gives the app role no write and stops the worker writing for another workspace', async () => {
    for (const statement of [
      (tx: { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<number> }) =>
        tx.$executeRaw`INSERT INTO instagram_insights_daily(account_id,instagram_account_id,day) VALUES(${A}::uuid,${igA}::uuid,'2020-01-01')`,
      (tx: { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<number> }) =>
        tx.$executeRaw`UPDATE instagram_insights_daily SET reach=1 WHERE account_id=${A}::uuid`,
      (tx: { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<number> }) =>
        tx.$executeRaw`DELETE FROM instagram_insights_daily WHERE account_id=${A}::uuid`,
    ]) await expect(withTenant(asA, (tx) => statement(tx))).rejects.toThrow(/permission denied/);
    // Workspace A's worker scope with B's Instagram account: the foreign key refuses it.
    await expect(asWorker(A, (tx) => tx.$executeRaw`INSERT INTO instagram_insights_daily(account_id,instagram_account_id,day)
      VALUES(${A}::uuid,${igB}::uuid,'2020-01-01')`)).rejects.toThrow();
    // A row for workspace B from workspace A's scope: RLS refuses it.
    await expect(asWorker(A, (tx) => tx.$executeRaw`INSERT INTO instagram_insights_daily(account_id,instagram_account_id,day)
      VALUES(${B}::uuid,${igB}::uuid,'2020-01-01')`)).rejects.toThrow();
    expect(await rowsOf(igB)).toEqual([]);
  });

  it('removes rows older than 400 days and keeps newer ones', async () => {
    await db.query(`INSERT INTO instagram_insights_daily(account_id,instagram_account_id,day,reach)
      VALUES($1,$2,current_date - 401,1),($1,$2,current_date - 399,2)`, [A, igA]);
    expect((await runDataRetentionSweep()).instagramInsights).toBeGreaterThanOrEqual(1);
    const days = (await rowsOf(igA)).map((row) => row.day);
    expect(days).not.toContain(dayAgo(401));
    expect(days[0]).toBe(dayAgo(399));
  });
});
