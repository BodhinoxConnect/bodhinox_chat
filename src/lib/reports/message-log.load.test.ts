// v1.3-n message log at volume. Opt-in and local-only:
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/reports/message-log.load.test.ts (env from .env.test.docker).
// One workspace with 300,000 outgoing and 300,000 incoming messages over 90 days in 5,000 chats: the first
// page, a deep page and a page of one customer each return in under 300 ms, the list reads
// messages_outbound_log_idx, and a 50,000-row export finishes in chunks of 5,000.
// Measured locally (Docker PostgreSQL, 2026-12-17; the test prints the line): first page 19 ms, deep page
// 49 ms, one customer 17 ms, a customer with 3 messages 12 ms, a source nothing matches 519 ms, a rare
// status 333 ms, export 4.9 s.
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { addDays, localDay, parseRange } from '@/lib/analytics/range';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { listMessageLog, messageLogRows, type MessageLogFilter } from './message-log';
import { buildMessageLogExport } from './message-log-export';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const MESSAGES = 300_000;
const PAGE_MS = 300;
/** Reading all 300,000 outgoing messages for a filter nothing matches (page budget 3 s, then a cursor). */
const SCAN_MS = 3_500;
let rareContact = '';
let a: TenantFixture | undefined, b: TenantFixture | undefined;
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;

beforeAll(async () => {
  if (!enabled) return;
  ({ a, b } = await createTenantPair({ label: 'msglog-load' }));
  const base = [a.accountId, a.users.owner.userId];
  await q(`INSERT INTO contacts(account_id,user_id,name,phone)
    SELECT $1, $2, 'Load ' || i, '9171' || lpad(i::text, 8, '0') FROM generate_series(1, 5000) i`, base);
  await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id)
    SELECT $1, $2, id, $3 FROM contacts WHERE account_id=$1 AND name LIKE 'Load %'`, [...base, a.whatsappConfigId]);
  // Triggers (unread counts, events) are not what is measured.
  await q(`DO $$ BEGIN SET LOCAL session_replication_role = replica;
    INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,created_at)
    SELECT '${a.accountId}'::uuid, k.ids[1 + (g.i / 2) % 5000], CASE WHEN g.i % 2 = 0 THEN 'customer' WHEN g.i % 4 = 1 THEN 'bot' ELSE 'agent' END,
      CASE WHEN g.i % 4 = 3 THEN '${a.users.owner.userId}'::uuid END, 'text', 'load message', CASE WHEN g.i % 50 = 1 THEN 'failed' ELSE 'delivered' END,
      now() - interval '1 minute' - g.i * interval '12.9 seconds'
    FROM generate_series(1, ${MESSAGES * 2}) AS g(i),
      (SELECT array_agg(c.id ORDER BY c.id) AS ids FROM conversations c JOIN contacts ct ON ct.id=c.contact_id WHERE c.account_id='${a.accountId}' AND ct.name LIKE 'Load %') k;
    END $$`);
  // One customer with three messages, 40 to 80 days old, of a status nothing else has.
  const [contact] = await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Rare','917299999999') RETURNING id", base);
  rareContact = contact.id;
  await q(`WITH c AS (INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id)
    INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
    SELECT $1, c.id, 'bot', 'text', 'rare', 'unknown', now() - d * interval '1 day' FROM c, unnest(ARRAY[40,60,80]) d`, [...base, rareContact, a.whatsappConfigId]);
  await q('ANALYZE messages');
  await q('ANALYZE conversations');
  await q('ANALYZE contacts');
}, 600_000);

afterAll(async () => {
  if (enabled && a && b) {
    // The volume rows first and without triggers: the cascade checks every referencing table once per message.
    await q(`DO $$ BEGIN SET LOCAL session_replication_role = replica; DELETE FROM messages WHERE account_id='${a.accountId}'; END $$`);
    await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 600_000);

const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
  const started = performance.now();
  const result = await work();
  return [result, performance.now() - started];
};

it.skipIf(!enabled)('pages and exports 300,000 outgoing messages within budget', async () => {
  const today = localDay(new Date(), 'UTC');
  const range = parseRange({ preset: 'custom', from: addDays(today, -89), to: today }, 'UTC');
  const filter: MessageLogFilter = { from: range.from, to: range.to, channel: null, whatsappConfigId: null, source: null, status: null, contactIds: null, cursor: null, limit: 50 };
  const asOwner = { accountId: a!.accountId, userId: a!.users.owner.userId, role: 'owner' as const };
  const page = (over: Partial<MessageLogFilter>) =>
    timed(() => withTenant(asOwner, (tx) => listMessageLog(tx, { accountId: a!.accountId, masked: false }, { ...filter, ...over })));
  await page({}); // opens the connection

  const [first, firstMs] = await page({});
  const deepAt = new Date(Date.now() - 70 * 86_400_000).toISOString().replace('Z', '000Z');
  const [deep, deepMs] = await page({ cursor: { at: deepAt, id: randomUUID() } });
  const contact = first.messages[0].contact.id;
  const [one, oneMs] = await page({ contactIds: [contact] });

  // Filters few or no messages match: the whole range is read, in bounded statements.
  const [none, noneMs] = await page({ source: 'api' });
  const [rare, rareMs] = await page({ status: 'unknown' });
  const [few, fewMs] = await page({ contactIds: [rareContact] });

  // The plan of the very statement the page runs.
  const plan = await withTenant(asOwner, async (tx) => {
    let statement: Prisma.Sql | null = null;
    const capture = { $queryRaw: async (sql: Prisma.Sql) => { statement = sql; return []; } } as unknown as TenantTransaction;
    await messageLogRows(capture, a!.accountId, filter, { withText: false });
    return JSON.stringify(await tx.$queryRaw(Prisma.sql`EXPLAIN ${statement!}`));
  });

  let bytes = 0;
  const [built, exportMs] = await timed(() => buildMessageLogExport(a!.accountId, randomUUID(),
    { from: range.startDay, to: range.endDay, timezone: 'UTC', log: { channel: null, numberId: null, source: null, status: null, contactIds: null, includeText: true } },
    new Date(), { maxRows: 50_000, chunk: 5_000, sink: () => ({ write: async (c) => { bytes += c.byteLength; }, finish: async () => bytes, abort: async () => {} }) }));
  console.info(`message-log.load: first page ${Math.round(firstMs)} ms, deep page ${Math.round(deepMs)} ms, one customer ${Math.round(oneMs)} ms, no match ${Math.round(noneMs)} ms, rare status ${Math.round(rareMs)} ms, customer with 3 messages ${Math.round(fewMs)} ms, 50,000-row export ${Math.round(exportMs)} ms`);

  expect([first.messages.length, deep.messages.length, one.messages.length]).toEqual([50, 50, 50]);
  expect(one.messages.every((m) => m.contact.id === contact)).toBe(true);
  expect([none.messages.length, rare.messages.length, few.messages.length]).toEqual([0, 3, 3]);
  expect([none.next_cursor, rare.next_cursor, few.next_cursor]).toEqual([null, null, null]);
  expect(plan).toContain('messages_outbound_log_idx');
  expect(built).toMatchObject({ rowCount: 50_000, truncated: true });
  for (const ms of [firstMs, deepMs, oneMs, fewMs]) expect(ms).toBeLessThan(PAGE_MS);
  for (const ms of [noneMs, rareMs]) expect(ms).toBeLessThan(SCAN_MS);
}, 300_000);
