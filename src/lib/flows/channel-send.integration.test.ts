// Phase 11 review fix (I6/I10) on a real PostgreSQL: Meta's is_echo webhook of
// an automated Instagram send can be stored before the sender writes its own
// row. The flow send must still succeed (intent 'accepted', not 'unknown'), and
// its bot row replaces the echo row under the same mid. Any other row with that
// mid is never overwritten. Meta is never called: fetch is stubbed per test.
// Batch D: a WhatsApp single-message send refused with a rate limit is retried
// under the same intent (log rows ids and codes only); a 5xx, a two-message
// interactive (media prelude) and Instagram are never retried, and an agent
// takeover during the wait stops the retry with the intent still 'failed'.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { storeInstagramSentMessage } from '@/lib/channels/sender';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { flowSend } from './channel-send';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const account = randomUUID();
const user = randomUUID();
const seed = String(Date.now()).slice(-9);
const scope = { accountId: account, role: 'owner' as const };
let owner: pg.Client;
let contact = '';
let conversation = '';
let waConversation = '';
let waContact = '';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const graphError = (status: number, code: number) => json(status, { error: { message: `(#${code}) refused`, type: 'OAuthException', code } });
const waAccepted = (id: string) => json(200, { messaging_product: 'whatsapp', contacts: [{ wa_id: '1' }], messages: [{ id }] });
const retryLog = async (conv: string) => (await owner.query(
  'SELECT outcome, attempt, reason_code, provider_message_id FROM send_retry_log WHERE account_id=$1 AND conversation_id=$2 ORDER BY created_at, attempt',
  [account, conv])).rows.map((r) => `${r.outcome}#${r.attempt}:${r.reason_code}${r.provider_message_id ? `:${r.provider_message_id}` : ''}`);
const storeEcho = (mid: string, text: string) => owner.query(
  `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status,interactive_payload)
   VALUES($1,$2,'agent','text',$3,$4,'sent','{"ig":{"external_echo":true}}'::jsonb)`, [account, conversation, text, mid]);
const rowsFor = async (mid: string) => (await owner.query(
  'SELECT sender_type, sender_id, content_text, interactive_payload FROM messages WHERE conversation_id=$1 AND message_id=$2',
  [conversation, mid])).rows;
const intentOf = async (key: string) => (await owner.query(
  'SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${key}`])).rows[0]?.status ?? null;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram flow send and an echo stored first', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Echo test','test-only-hash')", [user, `${user}@example.invalid`]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Echo race',$2)", [account, user]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    const ig = (await owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`,
      [account, `83${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], user],
    )).rows[0].id as string;
    contact = (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$4,$3) RETURNING id',
      [account, user, 'Echo customer', `+1419${seed.slice(-7)}`])).rows[0].id;
    await owner.query('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)',
      [account, contact, ig, `97${seed}`]);
    conversation = (await owner.query(
      `INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id`,
      [account, user, contact, ig])).rows[0].id;
    // An open messaging window.
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status)
      VALUES($1,$2,'customer','text','hi',$3,'sent')`, [account, conversation, `mid.in.${seed}`]);
    // A connected WhatsApp number and an open WhatsApp conversation (Batch D).
    const config = (await owner.query(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'connected',true) RETURNING id`,
      [account, user, `pn-${seed}`, encrypt('test-only-wa-token')])).rows[0].id as string;
    waContact = (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
      [account, user, `+1420${seed.slice(-7)}`, 'Retry customer'])).rows[0].id;
    waConversation = (await owner.query(
      `INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id) VALUES($1,$2,$3,'whatsapp',$4) RETURNING id`,
      [account, user, waContact, config])).rows[0].id;
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status)
      VALUES($1,$2,'customer','text','hi',$3,'sent')`, [account, waConversation, `wamid.in.${seed}`]);
  });
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=$1', [account]);
      await owner.query('DELETE FROM accounts WHERE id=$1', [account]);
      await owner.query('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  const send = (key: string, text: string) => withJobScope(scope, () => flowSend({ account_id: account, conversation_id: conversation }, key,
    { kind: 'text', args: { accountId: account, userId: user, conversationId: conversation, contactId: contact, text } }));

  it('keeps the bot row over an echo stored before it, and the intent is accepted', async () => {
    const mid = `mid.flow.${randomUUID()}`;
    // The echo lands while the Graph call is still returning.
    vi.stubGlobal('fetch', vi.fn(async () => { await storeEcho(mid, 'Your order shipped'); return json(200, { recipient_id: `97${seed}`, message_id: mid }); }));
    const key = `flow_test:${randomUUID()}`;
    await expect(send(key, 'Your order shipped')).resolves.toEqual({ whatsapp_message_id: mid, provider_message_id: mid });
    expect(await intentOf(key)).toBe('accepted');
    const rows = await rowsFor(mid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sender_type: 'bot', sender_id: null, content_text: 'Your order shipped' });
    expect(rows[0].interactive_payload).toBeNull();
  });

  // Batch D: automatic retry of rate-limited WhatsApp flow sends.
  const waText = (key: string, text: string) => withJobScope(scope, () => flowSend({ account_id: account, conversation_id: waConversation }, key,
    { kind: 'text', args: { accountId: account, userId: user, conversationId: waConversation, contactId: waContact, text } }));
  const waRows = async (text: string) => (await owner.query(
    'SELECT message_id FROM messages WHERE conversation_id=$1 AND sender_type=$2 AND content_text=$3', [waConversation, 'bot', text])).rows;

  it('retries a WhatsApp text refused with a rate limit and stores one message', async () => {
    await owner.query('DELETE FROM send_retry_log WHERE account_id=$1', [account]);
    const wamid = `wamid.retry.${randomUUID()}`;
    const fetchMock = vi.fn().mockResolvedValueOnce(graphError(400, 131056)).mockResolvedValueOnce(waAccepted(wamid));
    vi.stubGlobal('fetch', fetchMock);
    const key = `flow_test:${randomUUID()}`;
    await expect(waText(key, 'Retry hello')).resolves.toMatchObject({ whatsapp_message_id: wamid });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await intentOf(key)).toBe('accepted');
    expect(await waRows('Retry hello')).toEqual([{ message_id: wamid }]);
    expect(await retryLog(waConversation)).toEqual(['retrying#1:meta_131056', `sent#1:meta_131056:${wamid}`]);
  });

  it('an agent takeover during the wait stops the retry with the intent still failed (not unknown)', async () => {
    await owner.query('DELETE FROM send_retry_log WHERE account_id=$1', [account]);
    // The agent takes over right after the rate-limit refusal, before the retry's wait ends.
    const fetchMock = vi.fn(async () => {
      await owner.query('UPDATE conversations SET bot_paused=true WHERE id=$1', [waConversation]);
      return graphError(400, 131056);
    });
    vi.stubGlobal('fetch', fetchMock);
    const key = `flow_test:${randomUUID()}`;
    try {
      await expect(waText(key, 'Paused hello')).rejects.toBeInstanceOf(MetaApiError);
    } finally {
      await owner.query('UPDATE conversations SET bot_paused=false, bot_paused_until=NULL WHERE id=$1', [waConversation]);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await intentOf(key)).toBe('failed');
    expect(await waRows('Paused hello')).toEqual([]);
    expect(await retryLog(waConversation)).toEqual(['retrying#1:meta_131056', 'stopped#1:bot_paused']);
  });

  it('never retries a WhatsApp text whose outcome is ambiguous (HTTP 500)', async () => {
    await owner.query('DELETE FROM send_retry_log WHERE account_id=$1', [account]);
    const fetchMock = vi.fn(async () => graphError(500, 130429));
    vi.stubGlobal('fetch', fetchMock);
    const key = `flow_test:${randomUUID()}`;
    await expect(waText(key, 'Ambiguous hello')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await intentOf(key)).toBe('unknown');
    expect(await retryLog(waConversation)).toEqual([]);
  });

  it('never retries buttons with a media prelude (two messages in one send)', async () => {
    await owner.query('DELETE FROM send_retry_log WHERE account_id=$1', [account]);
    const fetchMock = vi.fn(async () => graphError(400, 131056));
    vi.stubGlobal('fetch', fetchMock);
    const key = `flow_test:${randomUUID()}`;
    await expect(withJobScope(scope, () => flowSend({ account_id: account, conversation_id: waConversation }, key, {
      kind: 'buttons', args: { accountId: account, userId: user, conversationId: waConversation, contactId: waContact, bodyText: 'Pick one',
        buttons: [{ id: 'a', title: 'A' }], media: { type: 'location', latitude: 12.97, longitude: 77.59 } },
    }))).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await intentOf(key)).toBe('failed');
    expect(await retryLog(waConversation)).toEqual([]);
  });

  it('never retries an Instagram send refused with a rate-limit code', async () => {
    await owner.query('DELETE FROM send_retry_log WHERE account_id=$1', [account]);
    const fetchMock = vi.fn(async () => graphError(400, 4));
    vi.stubGlobal('fetch', fetchMock);
    const key = `flow_test:${randomUUID()}`;
    await expect(send(key, 'Instagram hello')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await retryLog(conversation)).toEqual([]);
  });

  it('still stores the bot row when no echo arrived', async () => {
    const mid = `mid.flow.${randomUUID()}`;
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { recipient_id: `97${seed}`, message_id: mid })));
    const key = `flow_test:${randomUUID()}`;
    await send(key, 'Hello');
    expect(await intentOf(key)).toBe('accepted');
    expect(await rowsFor(mid)).toEqual([expect.objectContaining({ sender_type: 'bot', content_text: 'Hello' })]);
  });

  it('never overwrites a row with the same mid that is not an external echo', async () => {
    const mid = `mid.flow.${randomUUID()}`;
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,message_id,status)
      VALUES($1,$2,'agent',$3,'text','member text',$4,'sent')`, [account, conversation, user, mid]);
    const stored = await withTenant(scope, (tx) => storeInstagramSentMessage(tx, {
      accountId: account, conversationId: conversation, senderType: 'bot', senderId: null, contentType: 'text', contentText: 'bot text', messageId: mid,
    }), getWorkerPrisma());
    expect(stored).toBeNull();
    expect(await rowsFor(mid)).toEqual([expect.objectContaining({ sender_type: 'agent', sender_id: user, content_text: 'member text' })]);
  });
});
