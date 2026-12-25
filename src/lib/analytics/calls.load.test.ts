// v2.0-f call reports at volume. Opt-in and local-only:
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/analytics/calls.load.test.ts (env from .env.test.docker).
// 200,000 whatsapp_calls in one workspace over 366 days: 3 numbers, 5,000 contacts, 10 answering members,
// about 25% missed and 5% outbound. Asserts the live queries need no rollup table: the Calls page over
// the full 366 days (current and previous totals plus the breakdown) under 3,000 ms, the call_summary
// rows under 5,000 ms (statement timeouts are 15 s and 25 s), a 30-day page under 500 ms, and that a
// second identical read returns identical numbers.
// Measured locally (Docker PostgreSQL on a shared, busy machine, 2026-12-15; the test prints the line):
// callReport 366 days 1,384 ms, callSummaryRows 366 days 560 ms, callReport 30 days 128 ms.
// Before calls.ts turned JIT off per transaction and moved the returned-call window into the index
// scan, the same run took 4,967 ms, 2,422 ms and 2,389 ms (JIT compilation alone was ~380 ms a query).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { callReport, callSummaryRows } from './calls';
import { previousRange } from './http';
import { addDays, localDay, parseRange } from './range';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const CALLS = 200_000;
const REPORT_366_MS = 3_000;
const SUMMARY_366_MS = 5_000;
const REPORT_30_MS = 500;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

let a: TenantFixture | undefined;
let b: TenantFixture | undefined;

beforeAll(async () => {
  if (!enabled) return;
  ({ a, b } = await createTenantPair({ label: 'calls-load' }));
  const account = a.accountId;
  const numbers = [a.whatsappConfigId];
  for (const n of [1, 2]) {
    const [row] = await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'unused','connected',false) RETURNING id`, [account, a.users.owner.userId, `load${n}${Date.now()}`, `wabaload${n}${Date.now()}`]);
    numbers.push(row.id);
  }
  await q(`INSERT INTO contacts(account_id,user_id,name,phone)
    SELECT $1, $2, 'Load ' || i, '9170' || lpad(i::text, 8, '0') FROM generate_series(1, 5000) i`, [account, a.users.owner.userId]);
  const members = [...Object.values(a.users).map((u) => u.userId), ...Array.from({ length: 6 }, () => randomUUID())];
  await q(`WITH k AS (SELECT array_agg(id ORDER BY id) AS ids FROM contacts WHERE account_id=$1),
    g AS (SELECT i, now() - (i % 366) * interval '1 day' - ((i * 7919) % 86400) * interval '1 second' AS started FROM generate_series(1, $4::int) i)
    INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,answered_by,started_at,accepted_at,ended_at,
      duration_seconds,ended_by,last_event_at)
    SELECT $1, ($2::uuid[])[1 + g.i % 3], 'wacid.load-' || g.i,
      CASE WHEN g.i % 20 = 0 THEN 'outbound' ELSE 'inbound' END,
      CASE WHEN g.i % 20 = 0 THEN CASE WHEN g.i % 40 = 0 THEN 'completed' ELSE 'failed' END
        WHEN g.i % 4 = 1 THEN 'missed' WHEN g.i % 50 = 3 THEN 'rejected' ELSE 'completed' END,
      k.ids[1 + g.i % 5000],
      CASE WHEN g.i % 4 <> 1 AND g.i % 50 <> 3 AND g.i % 40 <> 20 THEN ($3::uuid[])[1 + g.i % 10] END,
      g.started,
      CASE WHEN g.i % 4 <> 1 AND g.i % 50 <> 3 AND g.i % 40 <> 20 THEN g.started + (g.i % 30) * interval '1 second' END,
      g.started + (30 + g.i % 600) * interval '1 second',
      CASE WHEN g.i % 4 <> 1 AND g.i % 50 <> 3 AND g.i % 40 <> 20 AND g.i % 7 <> 0 THEN g.i % 570 END,
      'webhook', g.started
    FROM g, k`, [account, numbers, members, CALLS]);
  await q('ANALYZE whatsapp_calls');
}, 600_000);

afterAll(async () => {
  if (enabled && a && b) {
    await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 300_000);

const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
  const started = performance.now();
  const result = await work();
  return [result, performance.now() - started];
};

it.skipIf(!enabled)('[OPS-02] reads 200,000 calls live within budget, repeatably', async () => {
  const today = localDay(new Date(), 'UTC');
  const year = parseRange({ from: addDays(today, -365), to: today }, 'UTC');
  const month = parseRange({ preset: '30d' }, 'UTC');
  const asOwner = { accountId: a!.accountId, userId: a!.users.owner.userId, role: 'owner' as const };

  const [first, reportMs] = await timed(() => withTenant(asOwner, (tx) => callReport(tx, a!.accountId, year, previousRange(year))));
  const [second] = await timed(() => withTenant(asOwner, (tx) => callReport(tx, a!.accountId, year, previousRange(year))));
  const [rows, summaryMs] = await timed(() => withTenant({ accountId: a!.accountId, role: 'owner' },
    (tx) => callSummaryRows(tx, a!.accountId, year, 100_001), getWorkerPrisma()));
  const [, monthMs] = await timed(() => withTenant(asOwner, (tx) => callReport(tx, a!.accountId, month, previousRange(month))));
  console.info(`calls.load: callReport 366d ${Math.round(reportMs)} ms, callSummaryRows 366d ${Math.round(summaryMs)} ms, callReport 30d ${Math.round(monthMs)} ms`);

  expect(first.totals.incoming + first.totals.outgoing).toBeGreaterThan(CALLS * 0.95);
  expect(first.totals.missed / first.totals.incoming).toBeGreaterThan(0.2);
  expect(first.numbers).toHaveLength(3);
  expect(first.agents.length).toBeGreaterThanOrEqual(10);
  expect(second).toEqual(first);
  expect(rows.reduce((s, r) => s + r.incoming, 0)).toBe(first.totals.incoming);
  expect(reportMs).toBeLessThan(REPORT_366_MS);
  expect(summaryMs).toBeLessThan(SUMMARY_366_MS);
  expect(monthMs).toBeLessThan(REPORT_30_MS);
}, 300_000);
