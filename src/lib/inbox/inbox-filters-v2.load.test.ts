// v3.0-b slow-query check: every new chat list filter, alone and combined, over 20,000 chats, read by an
// agent who sees half of them. The numbers must equal a direct count and no call may come near the list's
// 8 s statement limit. Small enough (seconds) to run with the other database tests.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { listInboxConversations, matchingConversationIds } from './conversation-list';
import { parseListQuery } from './inbox-filters';

const enabled = Boolean(fixtureDatabaseUrls());
const CHATS = 20_000;
const CALL_MS = 6_000;
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
/** Without row triggers and key checks: what they do per row is not measured here, and takes minutes. */
async function bulk(statements: [string, unknown[]][]): Promise<void> {
  const client = await fixtureOwnerPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    for (const [sql, params] of statements) await client.query(sql, params);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
let a: TenantFixture | undefined, b: TenantFixture | undefined;
let field = '', campaign = '';

describe.skipIf(!enabled)('chat list filters v2 at volume (v3.0-b)', { timeout: 300_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'filters-load' }));
    const base = [a.accountId, a.users.owner.userId];
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT(account_id) DO UPDATE SET agent_visibility='assigned_or_team'`, [a.accountId]);
    // The fixture's own chat is not part of the numbers below.
    await q('DELETE FROM conversations WHERE account_id=$1', [a.accountId]);
    // n (1..20,000) is the last digits of the phone: every group below is picked by it.
    await bulk([[`INSERT INTO contacts(account_id,user_id,name,phone,blocked_at)
      SELECT $1, $2, 'Load ' || i, '9172' || lpad(i::text, 8, '0'), CASE WHEN i % 667 = 0 THEN now() END FROM generate_series(1, $3::int) i`, [...base, CHATS]],
    [`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id,last_message_at)
      SELECT $1, $2, c.id, $3, CASE WHEN right(c.phone, 8)::int % 2 = 1 THEN $4::uuid ELSE $2::uuid END, now() - right(c.phone, 8)::int * interval '7 minutes'
      FROM contacts c WHERE c.account_id=$1 AND c.name LIKE 'Load %'`, [...base, a.whatsappConfigId, a.users.agent.userId]],
    // A customer message in every chat, then a team reply in half of them.
    [`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
      SELECT $1, cv.id, s.sender, 'text', 'load message', 'delivered', cv.last_message_at - s.back
      FROM conversations cv JOIN contacts c ON c.id=cv.contact_id,
        (VALUES ('customer', interval '2 minutes'), ('agent', interval '1 minute')) s(sender, back)
      WHERE cv.account_id=$1 AND c.name LIKE 'Load %' AND (s.sender = 'customer' OR right(c.phone, 8)::int % 4 < 2)`, [a.accountId]]]);
    const campaigns = (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status) SELECT $1, $2, 'Load ' || i, 'offer', 'sent' FROM generate_series(1, 5) i RETURNING id::text`, base)).map((r) => r.id as string);
    campaign = campaigns[0];
    await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at)
      SELECT $1, ($2::uuid[])[1 + right(phone, 8)::int / 10 % 5], id, 'sent', now() FROM contacts
      WHERE account_id=$1 AND name LIKE 'Load %' AND right(phone, 8)::int % 10 = 1`, [a.accountId, campaigns]);
    field = (await q("INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,'Load city') RETURNING id::text", base))[0].id;
    await q(`INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value)
      SELECT $1, id, $2, CASE WHEN right(phone, 8)::int % 20 = 1 THEN 'Pune' ELSE 'Delhi' END FROM contacts
      WHERE account_id=$1 AND name LIKE 'Load %' AND right(phone, 8)::int % 10 = 1`, [a.accountId, field]);
    for (const table of ['contacts', 'conversations', 'messages', 'broadcasts', 'broadcast_recipients', 'contact_custom_values']) await q(`ANALYZE ${table}`);
  }, 300_000);
  beforeEach(() => { vi.stubEnv('INBOX_FILTERS_V2_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a && b) {
      // The bulk rows first: a cascade checks every referencing table once per row.
      const tables = ['broadcast_recipients', 'contact_custom_values', 'messages', 'conversations', 'contacts'];
      const account = a.accountId;
      await bulk(tables.map((table): [string, unknown[]] => [`DELETE FROM ${table} WHERE account_id=$1`, [account]]));
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 300_000);

  it('the Blocked view\'s index is built and valid', async () => {
    expect(await q("SELECT indisvalid FROM pg_index WHERE indexrelid='contacts_blocked_idx'::regclass")).toEqual([{ indisvalid: true }]);
  });

  it('answers every filter correctly and in time', async () => {
    const asAgent = { accountId: a!.accountId, userId: a!.users.agent.userId, role: 'agent' as const };
    const day = async (ago: number) => (await q("SELECT to_char(now() AT TIME ZONE 'Asia/Kolkata' - $1 * interval '1 day', 'YYYY-MM-DD') AS d", [ago]))[0].d as string;
    const from = await day(30), to = await day(10);
    const inRange = `(cv.last_message_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN '${from}' AND '${to}'`;
    // The same groups, written directly over the seed's own numbers (n).
    const cases: [string, Record<string, string>, string][] = [
      ['no filter', {}, 'TRUE'],
      ['dates', { lm_from: from, lm_to: to }, inRange],
      ['any campaign', { campaign: 'any' }, 'n % 10 = 1'],
      ['one campaign', { campaign }, 'n % 10 = 1 AND n / 10 % 5 = 0'],
      ['field is', { cf: field, cf_v: 'pune' }, 'n % 20 = 1'],
      ['field contains', { cf: field, cf_op: 'contains', cf_v: 'el' }, 'n % 20 = 11'],
      ['field set', { cf: field, cf_op: 'set' }, 'n % 10 = 1'],
      ['customer last', { last_by: 'customer' }, 'n % 4 >= 2'],
      ['team last', { last_by: 'team' }, 'n % 4 < 2'],
      ['blocked', { filter: 'blocked' }, 'n % 667 = 0'],
      ['combined', { filter: 'open', lm_from: from, lm_to: to, campaign: 'any', cf: field, cf_v: 'pune', last_by: 'team' }, `n % 20 = 1 AND n % 4 < 2 AND ${inRange}`],
    ];
    await listInboxConversations(asAgent, parseListQuery(new URLSearchParams())); // opens the connection
    const slow: string[] = [];
    for (const [name, params, where] of cases) {
      const query = parseListQuery(new URLSearchParams(params), { filtersV2: true });
      const [{ n: expected }] = await q(`SELECT count(*)::int AS n FROM (SELECT cv.*, right(c.phone, 8)::int AS n FROM conversations cv JOIN contacts c ON c.id=cv.contact_id
        WHERE cv.account_id=$1 AND c.name LIKE 'Load %' AND cv.assigned_agent_id=$2) cv WHERE ${where}`, [a!.accountId, a!.users.agent.userId]);
      expect(expected, name).toBeGreaterThan(0);
      const started = performance.now();
      const page = await listInboxConversations(asAgent, query);
      const pageMs = performance.now() - started;
      const ids = await withTenant(asAgent, (tx) => matchingConversationIds(tx, asAgent, query, 5000));
      const idsMs = performance.now() - started - pageMs;
      console.info(`filters-v2 load: ${name}: ${expected} chats, page ${Math.round(pageMs)} ms, ids ${Math.round(idsMs)} ms`);
      expect(page.counts?.total, name).toBe(expected);
      expect(page.conversations.length, name).toBe(Math.min(expected, 50));
      expect(ids.length, name).toBe(Math.min(expected, 5001));
      if (pageMs > CALL_MS || idsMs > CALL_MS) slow.push(name);
    }
    expect(slow).toEqual([]);
  });
});
