// Backlog 316 at volume. Opt-in and local-only: RUN_LOAD_TESTS=1, one worker, env from .env.test.docker.
// 100,000 runs of one flow on three versions over 366 days with 600,000 events, beside 100,000 runs of other flows. Reads as the app
// role with the row rules, after ANALYZE. The test prints the times; statements stop after 15 seconds.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { flowReport } from './flow-report';
import { flowStats, runAnalytics } from './queries';
import { parseRange } from './range';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let pair: { a: TenantFixture; b: TenantFixture } | undefined;
let flow = '', event = '';

beforeAll(async () => {
  if (!enabled) return;
  pair = await createTenantPair({ label: 'flow-report-load' });
  const account = pair.a.accountId, user = pair.a.users.owner.userId;
  const flows = (await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,trigger_type,status) SELECT $1, $2, 'Load ' || i, 'keyword', 'active'
    FROM generate_series(1, 2) i RETURNING id`, [account, user])).map((f) => f.id);
  flow = flows[0];
  const nodes = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ node_key: `n${i}`, node_type: 'send_message', config: { text: 'x'.repeat(200) } })));
  await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,fallback_policy,channel_scope,nodes)
    SELECT $1, f, v, 'keyword', '{}', '{}', 'whatsapp', $3 FROM unnest($2::uuid[]) f, generate_series(1, 3) v`, [account, flows, nodes]);
  await q('UPDATE flows f SET published_version_id=(SELECT id FROM flow_versions v WHERE v.flow_id=f.id AND version=3) WHERE id = ANY($1::uuid[])', [flows]);
  [{ id: event }] = await q<{ id: string }>("INSERT INTO conversion_event_types(account_id,name) VALUES($1,'Load') RETURNING id", [account]);
  await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,status,flow_version_id,started_at)
    SELECT $1, ($2::uuid[])[1 + i % 2], $3, (ARRAY['completed','completed','handed_off','timed_out','failed'])[1 + i % 5],
      (SELECT id FROM flow_versions v WHERE v.flow_id=($2::uuid[])[1 + i % 2] AND version=1 + (i / 2) % 3), now() - ((i * 7919) % 31622400) * interval '1 second'
    FROM generate_series(1, 200000) i`, [account, flows, user]);
  await q(`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,created_at)
    SELECT account_id, id, CASE WHEN n = 5 THEN 'reply_received' ELSE 'node_entered' END, 'n' || (n * 3), started_at + n * interval '20 seconds'
    FROM flow_runs, generate_series(0, 5) n WHERE account_id=$1`, [account]);
  await q(`INSERT INTO conversion_event_log(account_id,event_type_id,flow_run_id,node_key,channel,occurred_at)
    SELECT account_id, $2, id, 'n9', 'whatsapp', started_at + interval '1 minute' FROM flow_runs WHERE account_id=$1 AND status='completed'`, [account, event]);
  await q('ANALYZE flow_runs, flow_run_events, flow_versions, conversion_event_log');
}, 600_000);

afterAll(async () => {
  if (enabled && pair) {
    await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 600_000);

it.skipIf(!enabled)('answers for a busy flow well before the statement limit', async () => {
  const context = { accountId: pair!.a.accountId, userId: pair!.a.users.owner.userId, role: 'viewer' as const };
  for (const [name, limit, range] of [['30 days', 1_500, parseRange({ preset: '30d' }, 'UTC')],
    ['366 days', 7_500, parseRange({ from: new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) }, 'UTC')]] as const)
    for (const goal of ['step:n9', `event:${event}`]) {
      const start = performance.now();
      const report = await runAnalytics(context, (tx) => flowReport(tx, context.accountId, range, { flowId: flow, goal }));
      const took = performance.now() - start;
      const stats = await runAnalytics(context, (tx) => flowStats(tx, context.accountId, range, flow));
      process.stdout.write(`flowReport ${name} ${goal.slice(0, 5)}: ${Math.round(took)} ms for ${stats.started} runs\n`);
      expect(report.versions.reduce((n, v) => n + v.started, 0)).toBe(stats.started);
      expect(took).toBeLessThan(limit);
    }
}, 120_000);
