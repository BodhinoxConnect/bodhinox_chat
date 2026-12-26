// A person's figures per number (backlog 315) at volume. Opt-in and local-only:
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/analytics/member-numbers.load.test.ts (env from .env.test.docker).
// One workspace with 75,000 messages over 180 days in 5,000 chats on three numbers and Instagram, in a table of 1.2 million shared
// with 40 others, as the app role with row rules on. The split is part of the one statement the detail already asks: it reads no
// message again (measured: 0.7 to 0.8 s for 90 days with it, 0.6 s without, on a busy laptop).
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { memberDetail } from './insights';
import { parseRange } from './range';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
/** Well under the 15 s after which a report is stopped, on a busy laptop. */
const REPORT_MS = 10_000;
const MESSAGES = 1_200_000;
let a: TenantFixture | undefined, b: TenantFixture | undefined;
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
/** Triggers (unread counts, events) are not what is measured. */
const quiet = (sql: string) => q(`DO $$ BEGIN SET LOCAL session_replication_role = replica; ${sql} END $$`);
/** The other workspaces, by name only: with the triggers off no row of theirs but messages is needed. */
const OTHERS = "SELECT md5('b315-load-' || n)::uuid AS id FROM generate_series(0, 39) AS n";

beforeAll(async () => {
  if (!enabled) return;
  ({ a, b } = await createTenantPair({ label: 'b315-load' }));
  const { accountId, users: { owner, agent } } = a, numbers = [a.whatsappConfigId];
  for (const n of [2, 3]) numbers.push((await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name)
    VALUES($1,$2,$3,$4,'x','connected',$5) RETURNING id::text AS id`, [accountId, owner.userId, `b315-${randomUUID()}`, `b315-waba-${randomUUID()}`, `Load ${n}`]))[0].id);
  // The agent may use one of the three numbers.
  await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [accountId, agent.userId]);
  await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [accountId, agent.userId, numbers[1]]);
  // Every fourth chat is on Instagram, the others on the three numbers in turn; one third are the agent's, half are resolved.
  await quiet(`
    INSERT INTO contacts(account_id,user_id,name,phone) SELECT '${accountId}', '${owner.userId}', 'Load ' || i, '9172' || lpad(i::text, 8, '0') FROM generate_series(1, 5000) i;
    INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,assigned_agent_id,created_at,resolved_at,lifecycle_state,status)
    SELECT '${accountId}', '${owner.userId}', id, CASE WHEN n % 4 = 0 THEN 'instagram' ELSE 'whatsapp' END, CASE WHEN n % 4 > 0 THEN (ARRAY['${numbers.join("','")}']::uuid[])[n % 4] END,
      CASE WHEN n % 4 = 0 THEN '${accountId}'::uuid END, CASE WHEN n % 3 = 0 THEN '${agent.userId}'::uuid END, now() - interval '180 days',
      CASE WHEN n % 2 = 0 THEN now() - (n % 180) * interval '1 day' END, CASE WHEN n % 2 = 0 THEN 'resolved' ELSE 'bot' END, CASE WHEN n % 2 = 0 THEN 'closed' ELSE 'open' END
    FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM contacts WHERE account_id='${accountId}' AND name LIKE 'Load %') c;`);
  // Oldest first and the workspaces mixed, as messages come in: every 16th belongs to the workspace that is read. Two of three answers are the agent's.
  await quiet(`
    INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at)
    SELECT CASE WHEN g.i % 16 = 0 THEN '${accountId}'::uuid ELSE md5('b315-load-' || (g.i * 7919::bigint / 16) % 40)::uuid END,
      CASE WHEN g.i % 16 = 0 THEN k.ids[1 + ((g.i / 32)::bigint * 7919 % cardinality(k.ids))::int] ELSE md5((g.i % 20000)::text)::uuid END,
      CASE WHEN s.n = 0 THEN 'customer' WHEN g.i % 3 > 0 THEN 'agent' ELSE 'bot' END,
      CASE WHEN s.n = 1 AND g.i % 3 > 0 THEN '${agent.userId}'::uuid END, 'text', repeat('load message ', 8), 'delivered', 'wamid.load.' || g.i,
      now() - interval '1 minute' - (${MESSAGES} - g.i) * (interval '180 days' / ${MESSAGES})
    FROM generate_series(1, ${MESSAGES}) AS g(i) CROSS JOIN LATERAL (SELECT (g.i / 16) % 2 AS n) s,
      (SELECT array_agg(c.id ORDER BY c.id) AS ids FROM conversations c JOIN contacts ct ON ct.id=c.contact_id WHERE c.account_id='${accountId}' AND ct.name LIKE 'Load %') k;`);
  for (const table of ['messages', 'conversations', 'contacts', 'whatsapp_config']) await q(`ANALYZE ${table}`);
}, 900_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  if (enabled && a && b) {
    // The volume rows first and without triggers: the cascade checks every referencing table once per message.
    await quiet(['messages', 'conversations', 'contacts'].map((table) => `DELETE FROM ${table} WHERE account_id IN ('${a!.accountId}','${b!.accountId}') OR account_id IN (${OTHERS});`).join(' '));
    await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 900_000);

interface Plan { 'Node Type': string; 'Relation Name'?: string; 'Actual Loops'?: number; 'Actual Rows'?: number; Plans?: Plan[] }
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

it.skipIf(!enabled)('reads no message again for the split, and stays within budget', async () => {
  const person = a!.users.agent.userId;
  for (const preset of ['30d', '90d'] as const) {
    const range = parseRange({ preset }, 'Asia/Kathmandu');
    for (const reader of [a!.users.admin, a!.users.agent]) {
      const run = (on: boolean) => {
        vi.stubEnv('TEAM_REPORTS_ENABLED', on ? 'true' : '');
        return withTenant(reader.context, async (tx) => {
          expect(await tx.$queryRaw`SELECT current_user::text AS role, row_security_active('messages') AS rls`).toEqual([{ role: 'bodhinox_app', rls: true }]);
          let plan: { ms: number; nodes: Plan[] } | undefined;
          const watched = new Proxy(tx, { get: (target, key) => key !== '$queryRaw' ? Reflect.get(target, key) : async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
            const statement = 'raw' in first ? Prisma.sql(first, ...values) : first;
            if (statement.sql.includes('FROM messages ')) {
              const [row] = await target.$queryRaw<{ 'QUERY PLAN': [{ Plan: Plan; 'Execution Time': number }] }[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`);
              plan = { ms: Math.round(row['QUERY PLAN'][0]['Execution Time']), nodes: nodes(row['QUERY PLAN'][0].Plan) };
              if (process.env.SHOW_PLANS) console.info(JSON.stringify(row['QUERY PLAN'][0].Plan, null, 1).split('\n').filter((l) => /Node Type|Relation|Subplan Name|Index (Name|Cond)|Actual (Rows|Total|Loops)/.test(l)).join('\n'));
            }
            return target.$queryRaw(statement);
          } }) as TenantTransaction;
          await memberDetail(watched, a!.accountId, range, person);
          const started = performance.now();
          const detail = await memberDetail(tx, a!.accountId, range, person);
          return { detail: detail!, plan: plan!, ms: Math.round(performance.now() - started) };
        });
      };
      const off = await run(false), on = await run(true);
      const reads = (plan: { nodes: Plan[] }) => plan.nodes.filter((n) => n['Relation Name'] === 'messages');
      expect(reads(on.plan).length).toBe(reads(off.plan).length);
      expect(reads(on.plan).filter((n) => n['Node Type'] === 'Seq Scan')).toEqual([]);
      const { numbers, ...rest } = on.detail;
      expect(rest).toEqual(off.detail);
      expect(numbers!.map((l) => l.key === 'other' || l.key === 'hidden' ? l.key : 'number').sort())
        .toEqual(reader.role === 'admin' ? ['number', 'number', 'number', 'other'] : ['hidden', 'number', 'other']);
      expect(numbers!.reduce((n, l) => n + l.msgs, 0)).toBe(rest.totals.msgs);
      console.info(`member-numbers.load ${preset} ${reader.role}: ${rest.totals.msgs} messages; with the split ${on.ms} ms (plan ${on.plan.ms}), without ${off.ms} ms (plan ${off.plan.ms})`);
      expect(on.ms).toBeLessThan(REPORT_MS);
    }
  }
}, 600_000);
