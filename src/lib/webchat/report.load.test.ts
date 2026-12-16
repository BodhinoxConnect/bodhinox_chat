// v1.2-w8 website chat report at volume. Opt-in and local-only:
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/webchat/report.load.test.ts (env from .env.test.docker).
// 100,000 visits over 90 days in one workspace beside 50,000 in another. Asserts the live report needs
// no new index or rollup: 30 days (with the previous period) under 2,000 ms (the statement timeout is
// 15 s), and the visits are read through web_chat_sessions_started_idx.
// Measured locally (Docker PostgreSQL on a shared, busy machine, 2026-12-16): 584 ms.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { previousRange } from '@/lib/analytics/http';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { webchatReport } from './report';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const VISITS = 100_000;
const REPORT_30_MS = 2_000;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

let a: TenantFixture | undefined;
let b: TenantFixture | undefined;

async function seed(t: TenantFixture, visits: number) {
  const [widget] = await q<{ id: string }>(`INSERT INTO web_widgets(account_id,name,public_key,allowed_domains)
    VALUES($1,'Load','wk_' || substr(md5(random()::text),1,24),ARRAY['shop.example.com']) RETURNING id`, [t.accountId]);
  await q(`INSERT INTO web_visitors(account_id,web_widget_id,token_hash)
    SELECT $1::uuid, $2::uuid, encode(sha256(($1::uuid::text || i)::bytea), 'hex') FROM generate_series(1, $3::int) i`, [t.accountId, widget.id, visits / 5]);
  await q(`WITH v AS (SELECT array_agg(id) AS ids FROM web_visitors WHERE account_id=$1)
    INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id,page_url,referrer_host,utm_source,device,browser,country,became_lead,started_at,last_seen_at)
    SELECT $1, $2, v.ids[1 + i % array_length(v.ids, 1)], 'https://shop.example.com/p' || (i % 400),
      CASE WHEN i % 3 = 0 THEN 'google.com' WHEN i % 3 = 1 THEN 'site' || (i % 50) || '.example.com' END,
      CASE WHEN i % 7 = 0 THEN 'campaign' || (i % 20) END, (ARRAY['desktop','mobile','tablet'])[1 + i % 3],
      (ARRAY['chrome','safari','edge','other'])[1 + i % 4], (ARRAY['IN','US','BR','KR','ES'])[1 + i % 5], i % 11 = 0, s.at, s.at
    FROM v, generate_series(1, $3::int) i, LATERAL (SELECT now() - ((i::bigint * 7919) % (90 * 86400)) * interval '1 second' AS at) s`,
  [t.accountId, widget.id, visits]);
}

beforeAll(async () => {
  if (!enabled) return;
  ({ a, b } = await createTenantPair({ label: 'webchat-report-load' }));
  await seed(a, VISITS);
  await seed(b, VISITS / 2);
  await q('ANALYZE web_chat_sessions');
}, 600_000);

afterAll(async () => {
  if (enabled && a && b) {
    await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 300_000);

it.skipIf(!enabled)('[OPS-02] reads a month of 100,000 visits live within budget, on the existing index', async () => {
  const month = parseRange({ preset: '30d' }, 'UTC');
  const t = a!;
  const started = performance.now();
  const r = await withTenant(t.context, (tx) => webchatReport(tx, t.accountId, month, previousRange(month), {}, new Date(Date.now() - 60 * 86_400_000)));
  const ms = performance.now() - started;
  console.info(`webchat report.load: webchatReport 30d ${Math.round(ms)} ms`);
  expect(r.totals.sessions).toBeGreaterThan(VISITS / 4);
  expect(r.previous?.sessions).toBeGreaterThan(VISITS / 4);
  expect(r.pages).toHaveLength(10);
  expect(ms).toBeLessThan(REPORT_30_MS);

  const week = parseRange({ preset: '7d' }, 'UTC');
  const plan = await withTenant(t.context, (tx) => tx.$queryRaw<Record<string, string>[]>`EXPLAIN SELECT count(*) FROM web_chat_sessions s
    WHERE s.account_id=${t.accountId}::uuid AND s.started_at >= ${week.from} AND s.started_at < ${week.to}`);
  expect(plan.map((row) => Object.values(row)[0]).join('\n')).toContain('web_chat_sessions_started_idx');
}, 300_000);
