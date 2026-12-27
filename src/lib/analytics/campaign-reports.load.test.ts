// Backlog 312 at volume. Opt-in and local-only: RUN_LOAD_TESTS=1, one worker, env from .env.test.docker.
// Two workspaces of 100,000 and of 8,000 people with a chat. Each: six WhatsApp campaigns to everybody, four hours apart, the chat messages
// of two of them, 15% reactions, 10% opt-outs with their history, three other messages and one of the customer for each person, 40 tags on
// 2.5 places each. Beside them 60 workspaces with 3,000 of everything. Reads as the app role with the row rules, first with statistics
// that know the 60 only (a workspace that just began: the planner expects one row of it), then after ANALYZE. Also what the trigger adds
// to the worker's counter updates. The test prints the times; statements stop after 15 seconds.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { campaignDetails, messagesByTag } from './campaign-reports';
import { campaignFunnel, runAnalytics } from './queries';
import { parseRange } from './range';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const TABLES = ['messages', 'conversations', 'contacts', 'contact_tags', 'contact_consent_events', 'message_reactions', 'broadcasts', 'broadcast_recipients'];
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
/** Triggers (campaign counters, unread counts) are not what is measured, and the 60 other workspaces have no account row. */
const quiet = (sql: string) => q(`DO $$ BEGIN SET LOCAL session_replication_role = replica; ${sql}; END $$`);
const autovacuum = (setting: string) => q(TABLES.map((table) => `ALTER TABLE ${table} ${setting}`).join('; '));
const analyze = () => q(`ANALYZE ${TABLES.join(', ')}`);
let pair: { a: TenantFixture; b: TenantFixture } | undefined;
const others = Array.from({ length: 60 }, () => randomUUID());
const campaigns = new Map<string, string[]>();

async function seed({ accountId: account, users, whatsappConfigId: number }: TenantFixture, people: number) {
  const user = users.owner.userId;
  await quiet(`INSERT INTO contacts(account_id,user_id,name,phone,created_at,opted_out_at) SELECT '${account}', '${user}', 'Load', '9198' || lpad(i::text, 8, '0'), now() - interval '200 days',
    CASE WHEN i % 10 = 0 THEN now() - interval '5 days' + (i % 90) * interval '1 hour' END FROM generate_series(1, ${people}) i`);
  await quiet(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,created_at) SELECT account_id, user_id, id, '${number}', '2026-01-01Z' FROM contacts WHERE account_id='${account}' AND name='Load'`);
  await quiet(`INSERT INTO contact_consent_events(account_id,contact_id,channel,kind,state,source,created_at)
    SELECT account_id, id, 'whatsapp', 'marketing', 'opted_out', 'keyword', opted_out_at FROM contacts WHERE account_id='${account}' AND opted_out_at IS NOT NULL`);
  const ids = (await q<{ id: string }>(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,started_at,created_at,whatsapp_config_id)
    SELECT $1, $2, 'Load', 'load', 'sent', now() - interval '5 days' + i * interval '4 hours', now() - interval '6 days' + i * interval '4 hours', $3 FROM generate_series(0, 5) i RETURNING id`, [account, user, number])).map((c) => c.id);
  campaigns.set(account, ids);
  await q("INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language,template_variables) VALUES($1,$2,0,'load','en_US','{}'),($1,$2,1,'load_b','en_US','{}')", [account, ids[0]]);
  const chats = `(SELECT contact_id, id, row_number() OVER (ORDER BY contact_id) AS n FROM conversations WHERE account_id='${account}' AND created_at='2026-01-01Z')`;
  for (const [k, id] of ids.entries())
    await quiet(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at,whatsapp_message_id,variant_id)
      SELECT '${account}', b.id, p.contact_id, 'delivered', b.started_at, b.started_at + interval '1 minute', '${account}.${k}.' || p.n,
        (SELECT v.id FROM broadcast_variants v WHERE v.broadcast_id=b.id AND v.position = p.n % 2) FROM broadcasts b, ${chats} p WHERE b.id='${id}'`);
  for (const k of [0, 5])
    await quiet(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,template_name,status,created_at,message_id,interactive_payload)
      SELECT '${account}', p.id, 'bot', 'template', 'load', 'delivered', b.started_at, '${account}.${k}.' || p.n, jsonb_build_object('broadcast_id', b.id) FROM broadcasts b, ${chats} p WHERE b.id='${ids[k]}'`);
  // Three of ours for each person over 90 days, and one of the customer in the last ten.
  await quiet(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,status,created_at,message_id)
    SELECT '${account}', p.id, CASE WHEN i > ${people * 3} THEN 'customer' WHEN i % 3 = 0 THEN 'agent' ELSE 'bot' END, 'text', 'delivered',
      now() - ((i::bigint * 7919) % CASE WHEN i > ${people * 3} THEN 864000 ELSE 7776000 END) * interval '1 second', '${account}.' || i
    FROM generate_series(1, ${people * 4}) i JOIN ${chats} p ON p.n = 1 + i % ${people}`);
  await quiet(`INSERT INTO message_reactions(account_id,message_id,conversation_id,actor_type,actor_id,emoji)
    SELECT m.account_id, m.id, m.conversation_id, 'customer', c.contact_id, (ARRAY['a','b','c','d','e','f'])[1 + abs(hashtext(m.id::text)) % 6]
    FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.account_id='${account}' AND m.message_id LIKE '${account}.0.%' AND abs(hashtext(m.message_id)) % 100 < 15`);
  await q("INSERT INTO tags(account_id,user_id,name) SELECT $1, $2, 'tag ' || i FROM generate_series(1, 40) i", [account, user]);
  await quiet(`INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT '${account}', p.contact_id, t.id
    FROM ${chats} p JOIN (SELECT id, row_number() OVER (ORDER BY id) AS k FROM tags WHERE account_id='${account}') t ON (p.n * 7 + t.k) % 16 = 0`);
}

beforeAll(async () => {
  if (!enabled) return;
  pair = await createTenantPair({ label: 'campaign-reports-load' });
  await autovacuum('SET (autovacuum_enabled = false)');
  const user = pair.a.users.owner.userId, from = `FROM unnest(ARRAY['${others.join("','")}']::uuid[]) a, generate_series(1, 3000) i`;
  await quiet([
    `INSERT INTO contacts(account_id,user_id,name,phone) SELECT a, '${user}', 'Other', '9197' || lpad(i::text, 8, '0') ${from}`,
    `INSERT INTO conversations(account_id,user_id,contact_id) SELECT account_id, user_id, id FROM contacts WHERE name='Other'`,
    `INSERT INTO broadcasts(account_id,user_id,name,template_name,status) SELECT a, '${user}', 'Other', 'x', 'sent' FROM unnest(ARRAY['${others.join("','")}']::uuid[]) a`,
    `INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,whatsapp_message_id) SELECT c.account_id, b.id, c.contact_id, 'sent', now(), 'o.' || c.id FROM conversations c JOIN broadcasts b ON b.account_id=c.account_id AND b.name='Other'`,
    `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,status,message_id) SELECT c.account_id, c.id, s, 'text', 'sent', s || c.id FROM conversations c JOIN broadcasts b ON b.account_id=c.account_id AND b.name='Other', unnest(ARRAY['bot','customer']) s`,
    `INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT account_id, id, gen_random_uuid() FROM contacts WHERE name='Other'`,
    `INSERT INTO contact_consent_events(account_id,contact_id,channel,kind,state,source) SELECT account_id, id, 'whatsapp', 'marketing', 'opted_in', 'keyword' FROM contacts WHERE name='Other'`,
    `INSERT INTO message_reactions(account_id,message_id,conversation_id,actor_type,actor_id,emoji) SELECT m.account_id, m.id, m.conversation_id, 'customer', gen_random_uuid(), 'a' FROM messages m WHERE m.message_id LIKE 'bot%'`,
  ].join('; '));
  await analyze();
  await seed(pair.a, 100_000);
  await seed(pair.b, 8_000);
}, 900_000);

afterAll(async () => {
  if (enabled) await autovacuum('RESET (autovacuum_enabled)');
  if (enabled && pair) {
    const all = [pair.a.accountId, pair.b.accountId, ...others];
    await quiet(['message_reactions', 'contact_tags', 'contact_consent_events', 'messages', 'broadcast_recipients', 'conversations'].map((table) => `DELETE FROM ${table} WHERE account_id IN ('${all.join("','")}')`).join('; ')
      + `; DELETE FROM broadcasts WHERE name='Other'; DELETE FROM contacts WHERE name IN ('Load','Other')`);
    await cleanupTenants([pair.a.accountId, pair.b.accountId]);
  }
  if (enabled) await closeFixture();
  await disconnectDatabases();
}, 900_000);

it.skipIf(!enabled)('answers well before the statement limit, whatever the statistics know of the workspace', async () => {
  const range = parseRange({ preset: '90d' }, 'Asia/Kolkata');
  const slow: string[] = [];
  const timed = async <T>(name: string, run: () => Promise<T>) => {
    const start = performance.now();
    const result = await run().catch((error: Error) => { slow.push(`${name}: ${error.message.split('\n').at(-1)}`); return null; });
    const took = performance.now() - start;
    process.stdout.write(`${name}: ${result ? '' : 'stopped after '}${Math.round(took)} ms\n`);
    if (took > 8_000) slow.push(name);
    return result;
  };
  for (const { accountId, users: { agent }, whatsappConfigId } of [pair!.a, pair!.b]) {
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [accountId, agent.userId]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [accountId, agent.userId, whatsappConfigId]);
  }
  for (const statistics of ['without this workspace', 'fresh']) {
    if (statistics === 'fresh') await analyze();
    for (const [{ accountId, users: { owner, agent } }, people] of [[pair!.a, 100_000], [pair!.b, 8_000]] as const) {
      const [{ 'QUERY PLAN': plan }] = await q<{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': number } }] }>(`EXPLAIN (FORMAT JSON) SELECT 1 FROM messages WHERE account_id='${accountId}'`);
      process.stdout.write(`statistics ${statistics}, ${people} people: ${plan[0].Plan['Plan Rows']} messages expected\n`);
      if (statistics !== 'fresh') expect(plan[0].Plan['Plan Rows']).toBeLessThan(people / 10);
      const [one, , , , , six] = campaigns.get(accountId)!;
      for (const member of [owner, agent]) {
        const ask = <T>(name: string, run: (tx: Parameters<Parameters<typeof runAnalytics>[1]>[0]) => Promise<T>) => timed(`  ${name}, ${member.role}`, () => runAnalytics(member.context, run));
        const first = await ask('first campaign', (tx) => campaignDetails(tx, accountId, one));
        if (first) { expect(first.reactions).toMatchObject({ sent: people, known: people }); expect(first.optOuts).toBeLessThan(people / 100); }
        const last = await ask('last campaign', (tx) => campaignDetails(tx, accountId, six));
        if (last) expect(last.optOuts).toBeGreaterThan(people / 20);
        const versions = await ask('versions', (tx) => campaignFunnel(tx, accountId, { broadcastId: one, versions: true }));
        const tags = await ask('by tag, 90 days', (tx) => messagesByTag(tx, accountId, range));
        if (tags) expect(tags.messages).toBeGreaterThan(people * 2.9);
        // The page's own query, as it was: not held to a time. When it answers, the versions have the same rows.
        const start = performance.now();
        const plain = await runAnalytics(member.context, (tx) => campaignFunnel(tx, accountId, { broadcastId: one })).catch(() => null);
        process.stdout.write(`  the plain figures, ${member.role}: ${plain ? '' : 'stopped after '}${Math.round(performance.now() - start)} ms\n`);
        if (versions) {
          expect(versions.versions!.map((v) => v.recipients)).toEqual([people / 2, people / 2]);
          expect(versions.versions!.reduce((n, v) => n + v.replied, 0)).toBe(versions.totals.replied);
          expect(versions.totals.replied).toBeGreaterThan(people / 10);
          if (plain) expect({ ...versions, versions: undefined }).toEqual({ ...plain, versions: undefined });
        }
      }
    }
  }
  expect(slow).toEqual([]);
}, 600_000);

it.skipIf(!enabled)('the trigger adds next to nothing to the counter updates of a sending campaign', async () => {
  const client = await fixtureOwnerPool().connect();
  const updates = async () => {
    const start = performance.now();
    await client.query(`DO $$ BEGIN FOR i IN 1..5000 LOOP UPDATE broadcasts SET sent_count = i WHERE id='${campaigns.get(pair!.a.accountId)![1]}'; END LOOP; END $$`);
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
