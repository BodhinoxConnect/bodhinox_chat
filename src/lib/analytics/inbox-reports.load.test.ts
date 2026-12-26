// Inbox reports (backlog 318) at volume. Opt-in and local-only:
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/analytics/inbox-reports.load.test.ts (env from .env.test.docker).
// One workspace with 600,000 messages over 180 days in 20,000 chats, beside another with 300,000, every statement as the app role
// with row rules on: messages are read only through an index, for 90 days and for one number, and the present trends beside it.
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { inboxReport, unansweredChats } from './inbox-reports';
import { trendReport } from './insights';
import { parseRange } from './range';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
/** Well under the 15 s after which a report is stopped, on a busy laptop. */
const REPORT_MS = 10_000;
let a: TenantFixture | undefined, b: TenantFixture | undefined;
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;

/** Triggers (unread counts, events) are not what is measured. */
async function fill(w: TenantFixture, chats: number, messages: number) {
  await q(`DO $$ BEGIN SET LOCAL session_replication_role = replica;
    INSERT INTO contacts(account_id,user_id,name,phone) SELECT '${w.accountId}', '${w.users.owner.userId}', 'Load ' || i, '9172' || lpad(i::text, 8, '0') FROM generate_series(1, ${chats}) i;
    INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id,created_at,resolved_at,lifecycle_state,status)
    SELECT '${w.accountId}', '${w.users.owner.userId}', id, '${w.whatsappConfigId}', CASE WHEN n % 3 = 0 THEN '${w.users.agent.userId}'::uuid END, now() - interval '180 days',
      CASE WHEN n % 2 = 0 THEN now() - (n % 180) * interval '1 day' END, CASE WHEN n % 2 = 0 THEN 'resolved' ELSE 'bot' END, CASE WHEN n % 2 = 0 THEN 'closed' ELSE 'open' END
    FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM contacts WHERE account_id='${w.accountId}' AND name LIKE 'Load %') c;
    INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at,pricing_category,pricing_type,pricing_billable)
    SELECT '${w.accountId}'::uuid, k.ids[1 + ((g.i / 2)::bigint * 7919 % ${chats})::int], CASE WHEN g.i % 2 = 0 THEN 'customer' WHEN g.i % 4 = 1 THEN 'bot' ELSE 'agent' END,
      CASE WHEN g.i % 4 = 3 THEN '${w.users.owner.userId}'::uuid END, 'text', repeat('load message ', 8), 'delivered', 'wamid.${w.accountId}.' || g.i,
      now() - interval '1 minute' - g.i * (interval '180 days' / ${messages}), CASE WHEN g.i % 2 = 1 THEN 'service' END, CASE WHEN g.i % 2 = 1 THEN 'regular' END, CASE WHEN g.i % 2 = 1 THEN g.i % 3 = 0 END
    FROM generate_series(1, ${messages}) AS g(i),
      (SELECT array_agg(c.id ORDER BY c.id) AS ids FROM conversations c JOIN contacts ct ON ct.id=c.contact_id WHERE c.account_id='${w.accountId}' AND ct.name LIKE 'Load %') k;
    INSERT INTO sequence_message_sends(account_id,subscription_id,round_started_at,sequence_id,sequence_message_id,contact_id,status,channel_message_id)
    SELECT '${w.accountId}', gen_random_uuid(), now(), '${w.accountId}', '${w.accountId}', '${w.accountId}', 'sent', 'wamid.${w.accountId}.' || (g.i * 4 + 1) FROM generate_series(1, 20000) AS g(i);
    END $$`);
}

beforeAll(async () => {
  if (!enabled) return;
  ({ a, b } = await createTenantPair({ label: 'b318-load' }));
  await fill(a, 20_000, 600_000);
  await fill(b, 10_000, 300_000);
  await q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours) VALUES($1,'Asia/Kathmandu',$2)`,
    [a.accountId, JSON.stringify(Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:07', end: '17:00' }]])))]);
  for (const table of ['messages', 'conversations', 'contacts', 'sequence_message_sends']) await q(`ANALYZE ${table}`);
}, 900_000);

afterAll(async () => {
  if (enabled && a && b) {
    // The volume rows first and without triggers: the cascade checks every referencing table once per message.
    await q(`DO $$ BEGIN SET LOCAL session_replication_role = replica;
      ${['messages', 'sequence_message_sends', 'conversations', 'contacts'].map((table) => `DELETE FROM ${table} WHERE account_id IN ('${a!.accountId}','${b!.accountId}');`).join('\n      ')} END $$`);
    await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 900_000);

interface Plan { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; Plans?: Plan[] }
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

it.skipIf(!enabled)('reads 90 days of a large workspace through indexes and within budget', async () => {
  const range = parseRange({ preset: '90d' }, 'Asia/Kathmandu');
  for (const [user, name] of [[a!.users.admin, 'admin'], [a!.users.agent, 'agent']] as const) {
    const member = { accountId: a!.accountId, userId: user.userId, role: user.role };
    /** Runs the statements of a report as they are, each after its own EXPLAIN ANALYZE. */
    const explained = (run: (tx: TenantTransaction) => Promise<unknown>) => withTenant(user.context, async (tx) => {
      expect(await tx.$queryRaw`SELECT current_user::text AS role, row_security_active('messages') AS rls`).toEqual([{ role: 'bodhinox_app', rls: true }]);
      const plans: { ms: number; nodes: Plan[] }[] = [];
      const watched = new Proxy(tx, { get: (target, key) => key !== '$queryRaw' ? Reflect.get(target, key) : async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
        const statement = 'raw' in first ? Prisma.sql(first, ...values) : first;
        if (statement.sql.includes('FROM messages ')) {
          const [row] = await target.$queryRaw<{ 'QUERY PLAN': [{ Plan: Plan; 'Execution Time': number }] }[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`);
          plans.push({ ms: row['QUERY PLAN'][0]['Execution Time'], nodes: nodes(row['QUERY PLAN'][0].Plan) });
          if (process.env.SHOW_PLANS) console.info(JSON.stringify(row['QUERY PLAN'][0].Plan, null, 1).split('\n').filter((l) => /Node Type|Relation|Index (Name|Cond)|Actual (Rows|Total)|Sort (Method|Space)/.test(l)).join('\n'));
        }
        return target.$queryRaw(statement);
      } }) as TenantTransaction;
      await run(watched);
      return plans;
    });
    const timed = async (run: (tx: TenantTransaction) => Promise<unknown>) => {
      const started = performance.now();
      await withTenant(user.context, run);
      return Math.round(performance.now() - started);
    };
    for (const filters of [{}, { whatsappConfigId: a!.whatsappConfigId }]) {
      const runs = [(tx: TenantTransaction) => inboxReport(tx, a!.accountId, range, filters), (tx: TenantTransaction) => unansweredChats(tx, member, range, filters)];
      for (const run of runs)
        for (const plan of await explained(run)) {
          const reads = plan.nodes.filter((n) => n['Relation Name'] === 'messages' || n['Index Name']?.includes('messages'));
          expect(reads.length).toBeGreaterThan(0);
          expect(reads.map((n) => n['Node Type'])).not.toContain('Seq Scan');
        }
      const ms = [];
      for (const run of runs) ms.push(await timed(run));
      const present = await timed((tx) => trendReport(tx, a!.accountId, range, filters));
      console.info(`inbox-reports.load ${name} ${JSON.stringify(Object.keys(filters))}: report ${ms[0]} ms, list ${ms[1]} ms; the present trends ${present} ms`);
      for (const one of ms) expect(one).toBeLessThan(REPORT_MS);
    }
  }
}, 600_000);
