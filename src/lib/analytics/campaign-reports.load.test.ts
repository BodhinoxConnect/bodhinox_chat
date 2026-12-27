// Backlog 312 at volume. Opt-in and local-only: RUN_LOAD_TESTS=1, one worker, env from .env.test.docker.
// 100,000 people with a chat; six WhatsApp campaigns to all of them, four hours apart (600,000 recipients, 200,000 chat messages of two of
// them), 15,000 reactions, 10,000 opt-outs with their history, 300,000 other messages over 90 days, 40 tags on 250,000 places. Reads as
// the app role with the row rules, first with the statistics of an almost empty table, then after ANALYZE. Also what the trigger adds to
// the worker's counter updates. The test prints the times; statements stop after 15 seconds.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { campaignDetails, messagesByTag } from './campaign-reports';
import { campaignFunnel, runAnalytics } from './queries';
import { parseRange } from './range';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const PEOPLE = 100_000;
const TABLES = 'messages, conversations, contacts, contact_tags, contact_consent_events, message_reactions, broadcasts, broadcast_recipients';
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
/** Triggers (campaign counters, unread counts) are not what is measured. */
const quiet = (sql: string) => q(`DO $$ BEGIN SET LOCAL session_replication_role = replica; ${sql}; END $$`);
const autovacuum = (setting: string) => q(TABLES.split(', ').map((table) => `ALTER TABLE ${table} ${setting}`).join('; '));
let pair: { a: TenantFixture; b: TenantFixture } | undefined;
let campaigns: string[] = [];

beforeAll(async () => {
  if (!enabled) return;
  pair = await createTenantPair({ label: 'campaign-reports-load' });
  const account = pair.a.accountId, user = pair.a.users.owner.userId, number = pair.a.whatsappConfigId;
  // No automatic ANALYZE while the rows come in: the first round has the statistics of the empty tables.
  await autovacuum('SET (autovacuum_enabled = false)');
  await q(`ANALYZE ${TABLES}`);
  await quiet(`INSERT INTO contacts(account_id,user_id,name,phone,created_at,opted_out_at) SELECT '${account}', '${user}', 'Load', '9198' || lpad(i::text, 8, '0'), now() - interval '200 days',
    CASE WHEN i % 10 = 0 THEN now() - interval '5 days' + (i % 90) * interval '1 hour' END FROM generate_series(1, ${PEOPLE}) i`);
  await quiet(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,created_at) SELECT account_id, user_id, id, '${number}', '2026-01-01Z' FROM contacts WHERE account_id='${account}' AND name='Load'`);
  await quiet(`INSERT INTO contact_consent_events(account_id,contact_id,channel,kind,state,source,created_at)
    SELECT account_id, id, 'whatsapp', 'marketing', 'opted_out', 'keyword', opted_out_at FROM contacts WHERE account_id='${account}' AND opted_out_at IS NOT NULL`);
  campaigns = (await q<{ id: string }>(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,started_at,created_at,whatsapp_config_id)
    SELECT $1, $2, 'Load', 'load', 'sent', now() - interval '5 days' + i * interval '4 hours', now() - interval '6 days' + i * interval '4 hours', $3 FROM generate_series(0, 5) i RETURNING id`, [account, user, number])).map((c) => c.id);
  await q("INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language,template_variables) VALUES($1,$2,0,'load','en_US','{}'),($1,$2,1,'load_b','en_US','{}')", [account, campaigns[0]]);
  const people = `(SELECT contact_id, id, row_number() OVER (ORDER BY contact_id) AS n FROM conversations WHERE account_id='${account}' AND created_at='2026-01-01Z')`;
  for (const [k, id] of campaigns.entries())
    await quiet(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at,whatsapp_message_id,variant_id)
      SELECT '${account}', b.id, p.contact_id, 'delivered', b.started_at, b.started_at + interval '1 minute', '${account}.${k}.' || p.n,
        (SELECT v.id FROM broadcast_variants v WHERE v.broadcast_id=b.id AND v.position = p.n % 2) FROM broadcasts b, ${people} p WHERE b.id='${id}'`);
  for (const k of [0, 5])
    await quiet(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,template_name,status,created_at,message_id,interactive_payload)
      SELECT '${account}', p.id, 'bot', 'template', 'load', 'delivered', b.started_at, '${account}.${k}.' || p.n, jsonb_build_object('broadcast_id', b.id) FROM broadcasts b, ${people} p WHERE b.id='${campaigns[k]}'`);
  await quiet(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,status,created_at,message_id)
    SELECT '${account}', p.id, CASE WHEN i % 3 = 0 THEN 'agent' ELSE 'bot' END, 'text', 'delivered', now() - ((i::bigint * 7919) % 7776000) * interval '1 second', '${account}.' || i
    FROM generate_series(1, 300000) i JOIN ${people} p ON p.n = 1 + i % ${PEOPLE}`);
  await quiet(`INSERT INTO message_reactions(account_id,message_id,conversation_id,actor_type,actor_id,emoji)
    SELECT m.account_id, m.id, m.conversation_id, 'customer', c.contact_id, (ARRAY['a','b','c','d','e','f'])[1 + abs(hashtext(m.id::text)) % 6]
    FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.account_id='${account}' AND m.message_id LIKE '${account}.0.%' AND abs(hashtext(m.message_id)) % 100 < 15`);
  await q("INSERT INTO tags(account_id,user_id,name) SELECT $1, $2, 'tag ' || i FROM generate_series(1, 40) i", [account, user]);
  await quiet(`INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT '${account}', p.contact_id, t.id
    FROM ${people} p JOIN (SELECT id, row_number() OVER (ORDER BY id) AS k FROM tags WHERE account_id='${account}') t ON (p.n * 7 + t.k) % 16 = 0`);
}, 900_000);

afterAll(async () => {
  if (enabled) await autovacuum('RESET (autovacuum_enabled)');
  if (enabled && pair) {
    const own = `account_id='${pair.a.accountId}'`;
    await quiet(['message_reactions', 'contact_tags', 'contact_consent_events', 'messages', 'broadcast_recipients', 'conversations'].map((table) => `DELETE FROM ${table} WHERE ${own}`).join('; ')
      + `; DELETE FROM contacts WHERE ${own} AND name='Load'`);
    await cleanupTenants([pair.a.accountId, pair.b.accountId]);
  }
  if (enabled) await closeFixture();
  await disconnectDatabases();
}, 900_000);

it.skipIf(!enabled)('answers well before the statement limit, also with old statistics', async () => {
  const { accountId, users: { owner, agent } } = pair!.a;
  await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [accountId, agent.userId]);
  await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [accountId, agent.userId, pair!.a.whatsappConfigId]);
  const range = parseRange({ preset: '90d' }, 'Asia/Kolkata');
  const timed = async <T>(name: string, run: () => Promise<T>) => {
    const start = performance.now();
    const result = await run();
    const took = performance.now() - start;
    process.stdout.write(`${name}: ${Math.round(took)} ms\n`);
    expect(took, name).toBeLessThan(8_000);
    return result;
  };
  for (const statistics of ['old', 'fresh']) {
    if (statistics === 'fresh') await q(`ANALYZE ${TABLES}`);
    const known = await q<{ relname: string; n: number }>("SELECT relname, reltuples::int AS n FROM pg_class WHERE relname IN ('broadcast_recipients','messages') ORDER BY relname");
    process.stdout.write(`statistics ${statistics}: ${known.map((t) => `${t.relname} ${t.n}`).join(', ')}\n`);
    for (const member of [owner, agent]) {
      const first = await timed(`first campaign, ${member.role}`, () => runAnalytics(member.context, (tx) => campaignDetails(tx, accountId, campaigns[0])));
      expect(first.reactions).toMatchObject({ sent: PEOPLE, known: PEOPLE });
      expect(first.optOuts).toBeLessThan(1_000);
      const last = await timed(`last campaign, ${member.role}`, () => runAnalytics(member.context, (tx) => campaignDetails(tx, accountId, campaigns[5])));
      expect(last.optOuts).toBeGreaterThan(5_000);
      const versions = await timed(`versions, ${member.role}`, () => runAnalytics(member.context, (tx) => campaignFunnel(tx, accountId, { broadcastId: campaigns[0], versions: true })));
      expect(versions.versions!.map((v) => v.recipients)).toEqual([PEOPLE / 2, PEOPLE / 2]);
      // The page's own query, as it was: not held to a time, for comparison.
      const start = performance.now();
      const plain = await runAnalytics(member.context, (tx) => campaignFunnel(tx, accountId, { broadcastId: campaigns[0] })).then(() => 'answered', () => 'stopped');
      process.stdout.write(`the same without versions, ${member.role}: ${plain} after ${Math.round(performance.now() - start)} ms\n`);
      const tags = await timed(`by tag, 90 days, ${member.role}`, () => runAnalytics(member.context, (tx) => messagesByTag(tx, accountId, range)));
      expect(tags.messages).toBeGreaterThan(290_000);
    }
  }
}, 300_000);

it.skipIf(!enabled)('the trigger adds next to nothing to the counter updates of a sending campaign', async () => {
  const client = await fixtureOwnerPool().connect();
  const updates = async () => {
    const start = performance.now();
    await client.query(`DO $$ BEGIN FOR i IN 1..5000 LOOP UPDATE broadcasts SET sent_count = i WHERE id='${campaigns[1]}'; END LOOP; END $$`);
    return performance.now() - start;
  };
  try {
    await client.query('BEGIN');
    await updates();
    const [first, off, second] = [await updates(), await client.query('ALTER TABLE broadcasts DISABLE TRIGGER broadcast_state_event_update').then(updates), await client.query('ALTER TABLE broadcasts ENABLE TRIGGER broadcast_state_event_update').then(updates)];
    process.stdout.write(`5,000 counter updates: ${Math.round(first)} and ${Math.round(second)} ms with the trigger, ${Math.round(off)} ms without\n`);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}, 120_000);
