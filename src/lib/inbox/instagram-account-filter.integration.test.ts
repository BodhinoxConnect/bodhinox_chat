// Multi-account inbox (batch 1) on PostgreSQL with the constrained app role:
// the list's Instagram account filter (?ig_account=) returns only the chosen
// account's chats, `none` nothing (an Instagram chat always has its account:
// conversations_channel_sender_check), and another
// workspace's account id nothing; message search narrows the same way; and the
// New message send path refuses another workspace's WhatsApp number.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScopedClient } from '@/lib/data/server';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { loadSenderConfig } from '@/lib/whatsapp/sender-config';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { listInboxConversations } from './conversation-list';
import { listQueryParams, parseListQuery, type InboxListQuery } from './inbox-filters';
import { searchInboxMessages } from './search';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID();
const asA: Required<Omit<TenantContext, 'clientIp'>> = { accountId: accountA, userId: ownerA, role: 'owner' };
const asB: Required<Omit<TenantContext, 'clientIp'>> = { accountId: accountB, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-9);

let owner: pg.Client;
let igA1 = '', igA2 = '', igB = '', numberA = '', numberB = '';
let onA1 = '', onA2 = '', waA = '', onB = '';

/** The query of a URL, as the browser sends it (so the ?ig_account= parsing is part of the test). */
const query = (params: Record<string, string>): InboxListQuery => parseListQuery(new URLSearchParams(params));
const ids = async (actor: Required<Omit<TenantContext, 'clientIp'>>, q: InboxListQuery) =>
  (await listInboxConversations(actor, q, { limit: 100 })).conversations.map((row) => row.id).sort();

describe.skipIf(!ownerUrl || !appUrl)('Instagram account filter on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');

    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'IG filter test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'IG filter A',$2),($3,'IG filter B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, ownerA, accountB, ownerB]);
    const igAccount = async (accountId: string, userId: string, n: string) => (await owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id)
       VALUES($1,$2,$3,'enc-test-token',$4) RETURNING id::text`, [accountId, `${n}${seed}`, `ig_${n}_${seed}`, userId])).rows[0].id as string;
    [igA1, igA2, igB] = [await igAccount(accountA, ownerA, '61'), await igAccount(accountA, ownerA, '62'), await igAccount(accountB, ownerB, '63')];
    const number = async (accountId: string, userId: string, n: string) => (await owner.query(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status)
       VALUES($1,$2,$3,$4,$5,'connected') RETURNING id::text`, [accountId, userId, `${n}${seed}`, `9${n}${seed}`, encrypt('test-only-token')])).rows[0].id as string;
    [numberA, numberB] = [await number(accountA, ownerA, '64'), await number(accountB, ownerB, '65')];
    const contact = async (accountId: string, userId: string, n: string) => (await owner.query(
      'INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [accountId, userId, `1${n}${seed}`, `Contact ${n}`])).rows[0].id as string;
    const conversation = async (accountId: string, userId: string, contactId: string, channel: string, ig: string | null, wa: string | null) =>
      (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id,whatsapp_config_id,last_message_at)
        VALUES($1,$2,$3,$4,$5,$6,NOW()) RETURNING id::text`, [accountId, userId, contactId, channel, ig, wa])).rows[0].id as string;
    onA1 = await conversation(accountA, ownerA, await contact(accountA, ownerA, '71'), 'instagram', igA1, null);
    onA2 = await conversation(accountA, ownerA, await contact(accountA, ownerA, '72'), 'instagram', igA2, null);
    waA = await conversation(accountA, ownerA, await contact(accountA, ownerA, '74'), 'whatsapp', null, numberA);
    onB = await conversation(accountB, ownerB, await contact(accountB, ownerB, '75'), 'instagram', igB, null);
    for (const [accountId, conversationId] of [[accountA, onA1], [accountA, onA2], [accountB, onB]])
      await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_text,created_at) VALUES($1,$2,'customer','refund please',NOW())",
        [accountId, conversationId]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('lists only the chosen account\'s chats, and the rows say which account they are on', async () => {
    expect(await ids(asA, query({ ig_account: igA1 }))).toEqual([onA1]);
    expect(await ids(asA, query({ scope: 'instagram', ig_account: igA2.toUpperCase() }))).toEqual([onA2]);
    const page = await listInboxConversations(asA, query({ ig_account: igA1 }), { limit: 10 });
    expect(page.conversations[0]).toMatchObject({ id: onA1, instagram_account_id: igA1 });
    // Without the filter every chat is listed; junk is ignored, as the number filter does.
    expect(await ids(asA, query({}))).toEqual([onA1, onA2, waA].sort());
    expect(await ids(asA, query({ ig_account: "x' OR 1=1" }))).toEqual([onA1, onA2, waA].sort());
  });

  it('none lists nothing: the database refuses an Instagram chat without an account', async () => {
    expect(await ids(asA, query({ ig_account: 'none' }))).toEqual([]);
    await expect(owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,channel)
      SELECT account_id, user_id, contact_id, 'instagram' FROM conversations WHERE id=$1`, [onA1])).rejects.toThrow(/conversations_channel_sender_check/);
  });

  it('another workspace\'s account id lists nothing, never its chats', async () => {
    expect(await ids(asA, query({ ig_account: igB }))).toEqual([]);
    expect(await ids(asB, query({ ig_account: igA1 }))).toEqual([]);
    expect(await ids(asB, query({ ig_account: igB }))).toEqual([onB]);
  });

  it('a number filter beside an account filter narrows both (the All view)', async () => {
    expect(await ids(asA, query({ number: numberA }))).toEqual([waA]);
    expect(await ids(asA, parseListQuery(listQueryParams({ ...query({}), numberId: numberA, instagramAccountId: igA1 })))).toEqual([]);
  });

  it('message search narrows by account inside the workspace only', async () => {
    const search = (actor: Required<Omit<TenantContext, 'clientIp'>>, instagramAccountId: string) => withTenant(actor, (tx) =>
      searchInboxMessages(tx, actor, { query: 'refund', filters: { instagramAccountId }, limit: 20 }));
    expect((await search(asA, igA1)).results.map((r) => r.conversation_id)).toEqual([onA1]);
    expect((await search(asA, igB)).results).toEqual([]);
  });

  it('the New message send refuses another workspace\'s number', async () => {
    const db = createScopedClient(asA);
    await expect(loadSenderConfig(db, accountA, numberA)).resolves.toMatchObject({ id: numberA });
    const refused = await loadSenderConfig(db, accountA, numberB).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(NoNumberError);
    expect(refused).toMatchObject({ reason: 'not_found' });
  });
});
