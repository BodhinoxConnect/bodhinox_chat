// Recording availability (backlog 315) at volume. Opt-in and local-only:
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/presence-recording.load.test.ts (env from .env.test.docker).
// What a heartbeat costs with the triggers, and the report over 400 days of 50 members with 20 lines a day (400,000 lines) beside as many
// of another workspace, as the app role with row rules on. Measured on a busy laptop: see the pull request.
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { availabilityReport } from '@/lib/analytics/availability';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const MEMBERS = 50, DAYS = 400, LINES = 20;
let a: TenantFixture, b: TenantFixture;
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;

beforeAll(async () => {
  if (!enabled) return;
  ({ a, b } = await createTenantPair({ label: 'b315-spanload' }));
  await q(`INSERT INTO auth_users(id,email,full_name,password_hash) SELECT md5($1 || i)::uuid, $1 || i || '@example.invalid', 'Load ' || i, 'x' FROM generate_series(1, $2::int) i`, ['b315-span-', MEMBERS]);
  for (const { accountId } of [a, b]) {
    await q("INSERT INTO account_memberships(account_id,user_id,role) SELECT $1, md5('b315-span-' || i)::uuid, 'agent' FROM generate_series(1, $2::int) i", [accountId, MEMBERS]);
    await q("INSERT INTO presence_recording(account_id,enabled,since) VALUES($1,true,now() - interval '400 days')", [accountId]);
    // 20 lines of 20 minutes a day from 09:00, as they are written: by time, the members mixed.
    await q(`INSERT INTO member_presence_spans(account_id,user_id,status,started_at,ended_at)
      SELECT $1, md5('b315-span-' || m)::uuid, (ARRAY['online','online','busy','away'])[1 + n % 4], t, t + interval '20 minutes'
      FROM generate_series(1, $3::int) d, generate_series(0, $4::int - 1) n, generate_series(1, $2::int) m,
        LATERAL (SELECT date_trunc('day', now()) - d * interval '1 day' + interval '9 hours' + n * interval '25 minutes' AS t) s ORDER BY t, m`, [accountId, MEMBERS, DAYS, LINES]);
  }
  await q('ANALYZE member_presence_spans');
}, 600_000);

afterAll(async () => {
  if (enabled && a && b) {
    await cleanupTenants([a.accountId, b.accountId]);
    await q("DELETE FROM auth_users WHERE id IN (SELECT md5('b315-span-' || i)::uuid FROM generate_series(1, $1::int) i)", [MEMBERS]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 600_000);

interface Plan { 'Node Type': string; 'Relation Name'?: string; Plans?: Plan[] }
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

it.skipIf(!enabled)('reports over the whole history through the index', async () => {
  const run = (reader: 'admin' | 'agent', preset: string, member: string | null) => withTenant(a.users[reader].context, async (tx) => {
    expect(await tx.$queryRaw`SELECT current_user::text AS role, row_security_active('member_presence_spans') AS rls`).toEqual([{ role: 'bodhinox_app', rls: true }]);
    const range = parseRange(preset === 'year' ? { preset: 'custom', from: new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) } : { preset }, 'Asia/Kathmandu');
    const input = { accountId: a.accountId, userId: a.users[reader].userId, role: reader, range, member } as const;
    const plans: Plan[] = [];
    const watched = new Proxy(tx, { get: (target, key) => key !== '$queryRaw' ? Reflect.get(target, key) : async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
      const statement = 'raw' in first ? Prisma.sql(first, ...values) : first;
      const [row] = await target.$queryRaw<{ 'QUERY PLAN': [{ Plan: Plan }] }[]>(Prisma.sql`EXPLAIN (FORMAT JSON) ${statement}`);
      plans.push(...nodes(row['QUERY PLAN'][0].Plan));
      return target.$queryRaw(statement);
    } }) as TenantTransaction;
    await availabilityReport(watched, input);
    expect(plans.filter((n) => n['Relation Name'] === 'member_presence_spans' && n['Node Type'] === 'Seq Scan')).toEqual([]);
    const started = performance.now();
    const report = (await availabilityReport(tx, input))!;
    const ms = Math.round(performance.now() - started);
    console.info(`presence.load report ${reader} ${preset} ${member ? 'one person' : 'everybody'}: ${ms} ms, ${report.people?.length ?? report.days!.length} rows`);
    expect(ms).toBeLessThan(10_000);
    return report;
  });
  const [{ id }] = await q("SELECT md5('b315-span-1')::uuid::text AS id");
  for (const preset of ['7d', '30d', '90d', 'year']) {
    const everybody = await run('admin', preset, null);
    const days = (await run('admin', preset, id)).days!;
    const sum = days.reduce((n, d) => n + d.online, 0);
    expect(everybody.people!.find((p) => p.userId === id)!.online).toBeCloseTo(sum, 0);
  }
  await run('agent', 'year', null);
}, 600_000);

it.skipIf(!enabled)('costs a heartbeat next to nothing', async () => {
  const [{ user }] = await q("SELECT md5('b315-span-2')::uuid::text AS user");
  const client = await fixtureOwnerPool().connect();
  /** 500 heartbeats, each its own transaction without the wait for the disk; `away`: Bodhinox was closed for ten minutes before each. */
  const beats = async (label: string, away = false) => {
    const times: number[] = [];
    await client.query('SET synchronous_commit = off');
    await client.query("SELECT set_config('app.account_id',$1,false),set_config('app.user_id',$2,false),set_config('app.account_role','agent',false)", [a.accountId, user]);
    await client.query('SET ROLE bodhinox_app');
    try {
      for (let i = 0; i < 600; i++) {
        if (away) await client.query("UPDATE member_presence SET last_seen_at=now() - interval '10 minutes' WHERE account_id=app_account_id() AND user_id=app_user_id()");
        const started = performance.now();
        await client.query("SELECT touch_presence('online')");
        if (i >= 100) times.push(performance.now() - started);
      }
    } finally {
      await client.query('RESET ROLE');
    }
    times.sort((x, y) => x - y);
    console.info(`presence.load heartbeat ${label}: median ${times[250].toFixed(3)} ms, 95% ${times[475].toFixed(3)} ms`);
    return times[250];
  };
  const triggers = (state: 'ENABLE' | 'DISABLE') =>
    client.query(`ALTER TABLE member_presence ${state} TRIGGER member_presence_span_insert, ${state} TRIGGER member_presence_span_update`);
  try {
    await beats('to warm up');
    await triggers('DISABLE');
    await beats('without the triggers');
    await triggers('ENABLE');
    expect(await beats('with the triggers')).toBeLessThan(10);
    await q('UPDATE presence_recording SET enabled=false WHERE account_id=$1', [a.accountId]);
    await beats('after a gap, recording off', true);
    await q('UPDATE presence_recording SET enabled=true WHERE account_id=$1', [a.accountId]);
    expect(await beats('after a gap, recording on (one line ended, one begun)', true)).toBeLessThan(20);
  } finally {
    await triggers('ENABLE');
    client.release(true);
  }
}, 600_000);
