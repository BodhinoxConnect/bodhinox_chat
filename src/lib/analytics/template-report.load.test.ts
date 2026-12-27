// Backlog 327 at volume. Opt-in and local-only: RUN_LOAD_TESTS=1, one worker, env from .env.test.docker.
// 300,000 messages over 90 days in 20,000 chats: 60,000 campaign sends with their chat messages, 60,000 other template messages of five
// templates and 180,000 plain ones, and 10,000 people Meta refused. Reads as the app role with the row rules, after ANALYZE. The test
// prints the times; statements stop after 15 seconds.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { runAnalytics, templateDaily } from './queries';
import { parseRange } from './range';
import { templateReport } from './template-report';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
/** Triggers (campaign counters, unread counts) are not what is measured. */
const quiet = (sql: string) => q(`DO $$ BEGIN SET LOCAL session_replication_role = replica; ${sql}; END $$`);
let pair: { a: TenantFixture; b: TenantFixture } | undefined;
let templates: string[] = [];

beforeAll(async () => {
  if (!enabled) return;
  pair = await createTenantPair({ label: 'template-report-load' });
  const account = pair.a.accountId, user = pair.a.users.owner.userId, number = pair.a.whatsappConfigId;
  templates = (await q<{ id: string }>(`INSERT INTO message_templates(account_id,user_id,name,category,body_text,status)
    SELECT $1, $2, 'load_' || i, 'Marketing', 'x', 'APPROVED' FROM generate_series(0, 4) i RETURNING id`, [account, user])).map((t) => t.id);
  await q(`INSERT INTO contacts(account_id,user_id,name,phone) SELECT $1, $2, 'Load', '9199' || lpad(i::text, 8, '0') FROM generate_series(1, 20000) i`, [account, user]);
  await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) SELECT account_id, user_id, id, $2 FROM contacts WHERE account_id=$1 AND name='Load'`, [account, number]);
  await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,started_at,created_at,whatsapp_config_id)
    SELECT $1, $2, 'Load', 'load_' || (i % 5), 'sent', now() - i * interval '10 days', now() - i * interval '10 days', $3 FROM generate_series(1, 7) i`, [account, user, number]);
  await q('ANALYZE contacts, conversations, broadcasts');
  const broadcasts = `(SELECT id, template_name, started_at, row_number() OVER (ORDER BY started_at) AS k FROM broadcasts WHERE account_id='${account}' AND name='Load')`;
  const people = `(SELECT contact_id, id, row_number() OVER (ORDER BY contact_id) AS n FROM conversations WHERE account_id='${account}' AND contact_id IN (SELECT id FROM contacts WHERE account_id='${account}' AND name='Load'))`;
  await quiet(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at,whatsapp_message_id,error_code)
    SELECT '${account}', b.id, p.contact_id, CASE WHEN p.n % 7 = 0 THEN 'failed' ELSE 'delivered' END, CASE WHEN p.n % 7 > 0 THEN b.started_at END,
      CASE WHEN p.n % 7 > 0 THEN b.started_at END, CASE WHEN p.n % 7 > 0 THEN 'load.' || b.id || '.' || p.n END, CASE WHEN p.n % 7 = 0 THEN 131049 END
    FROM ${broadcasts} b JOIN ${people} p ON (p.n + b.k) % 2 = 0`);
  await quiet(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,template_name,status,created_at,message_id,interactive_payload,pricing_category,pricing_type,pricing_billable)
    SELECT '${account}', p.id, 'bot', 'template', b.template_name, 'delivered', b.started_at, 'load.' || b.id || '.' || p.n, jsonb_build_object('broadcast_id', b.id), 'marketing', 'regular', true
    FROM ${broadcasts} b JOIN ${people} p ON (p.n + b.k) % 2 = 0 WHERE p.n % 7 > 0`);
  await quiet(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,template_name,status,created_at,message_id,pricing_category,pricing_type,pricing_billable)
    SELECT '${account}', p.id, CASE WHEN i % 4 = 3 THEN 'customer' ELSE 'bot' END, CASE WHEN i % 4 = 0 THEN 'template' ELSE 'text' END,
      CASE WHEN i % 4 = 0 THEN 'load_' || (i / 4 % 5) END, 'delivered', now() - ((i::bigint * 7919) % 7776000) * interval '1 second', 'chat.' || i, 'utility', 'regular', true
    FROM generate_series(1, 240000) i JOIN ${people} p ON p.n = 1 + i % 20000`);
  await q('ANALYZE messages, conversations, contacts, broadcasts, broadcast_recipients, sequence_message_sends');
}, 600_000);

afterAll(async () => {
  if (enabled && pair) {
    // The volume rows first and without triggers, as in inbox-reports.load.test.ts.
    await quiet(['messages', 'broadcast_recipients'].map((table) => `DELETE FROM ${table} WHERE account_id='${pair!.a.accountId}'`).join('; '));
    await cleanupTenants([pair.a.accountId, pair.b.accountId]);
  }
  if (enabled) await closeFixture();
  await disconnectDatabases();
}, 600_000);

it.skipIf(!enabled)('answers for one and for five templates well before the statement limit', async () => {
  const { accountId, users: { owner, agent } } = pair!.a;
  await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [accountId, agent.userId]);
  await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [accountId, agent.userId, pair!.a.whatsappConfigId]);
  for (const [days, count, limit] of [['30d', 1, 3_000], ['90d', 1, 5_000], ['90d', 5, 7_500]] as const)
    for (const member of [owner, agent]) {
      const range = parseRange({ preset: days }, 'UTC');
      const start = performance.now();
      const report = await runAnalytics(member.context, (tx) => templateReport(tx, accountId, range,
        { templateId: templates[0], withIds: templates.slice(1, count).join(',') || null }, member === owner));
      const took = performance.now() - start;
      const again = performance.now();
      const rows = await runAnalytics(member.context, (tx) => templateDaily(tx, accountId, range, count === 1 ? 'load_0' : null));
      const present = performance.now() - again;
      const sent = report.templates.reduce((n, f) => n + f.sent, 0);
      process.stdout.write(`templateReport ${days}, ${count} template(s), ${member.role}: ${Math.round(took)} ms for ${sent} sends and ${report.templates.reduce((n, f) => n + f.refused, 0)} refused; the present report ${Math.round(present)} ms\n`);
      expect(sent).toBe(rows.reduce((n, r) => n + r.sent, 0));
      expect(took).toBeLessThan(limit);
    }
}, 180_000);
