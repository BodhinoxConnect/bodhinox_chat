// An unsent Instagram DM on PostgreSQL: with INSTAGRAM_MESSAGE_UNSEND_ENABLED on, exactly the customer's message is
// cleared and marked; off, nothing changes. Deliveries run through the real webhook job; Meta is never called.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { DELETED_PREVIEW } from '@/lib/inbox/deleted-message';

vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

import { persistInstagramWebhook } from './webhook';
import { processInstagramWebhookJob } from './process-webhook';
import { handleInstagramJob, INSTAGRAM_MESSAGE_UNSEND_RETRY_JOB } from './jobs';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const seed = String(Date.now()).slice(-9);
const igA = `84${seed}`, igB = `85${seed}`;
const receipts: string[] = [];
let owner: pg.Client;
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

async function deliver(accountIgId: string, from: string, message: Record<string, unknown>, at = Date.now() - 60_000) {
  const body = { object: 'instagram', entry: [{ id: accountIgId, time: Date.now() + (++n), messaging: [{ sender: { id: from }, recipient: { id: accountIgId }, timestamp: at, message }] }] };
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
const unsend = (accountIgId: string, from: string, mid: string, at?: number) => deliver(accountIgId, from, { mid, is_deleted: true }, at);
const stored = async (accountId: string, mid: string) => (await owner.query(
  'SELECT * FROM messages WHERE account_id=$1 AND (message_id=$2 OR starts_with(message_id, $3)) ORDER BY message_id', [accountId, mid, `${mid}#`])).rows;
const chat = async (id: string) => (await owner.query('SELECT * FROM conversations WHERE id=$1', [id])).rows[0];
const firstMessage = async (conversationId: string) => (await owner.query(
  'SELECT c.first_message_text AS t FROM contacts c JOIN conversations v ON v.contact_id=c.id WHERE v.id=$1', [conversationId])).rows[0].t;
const retries = async () => (await owner.query('SELECT payload, max_attempts FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type=$2', [[A, B], INSTAGRAM_MESSAGE_UNSEND_RETRY_JOB])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('unsent Instagram DMs on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Unsend test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Unsend A',$2),($3,'Unsend B',$4)", [A, userA, B, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, userA, B, userB]);
    for (const [account, user, ig] of [[A, userA, igA], [B, userB, igB]])
      await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,$3,$4,$5,$6)`, [account, ig, `shop${ig}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], user]);
  });
  beforeEach(async () => {
    for (const [key, value] of Object.entries({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
      INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', INSTAGRAM_MESSAGE_UNSEND_ENABLED: 'true' })) vi.stubEnv(key, value);
    await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]).catch(() => undefined);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it.each(['', 'false', 'TRUE'])('switch %j: the message stays and the unsend is only counted', async (value) => {
    vi.stubEnv('INSTAGRAM_MESSAGE_UNSEND_ENABLED', value);
    const from = next('6'), mid = next('mid-off');
    await deliver(igA, from, { mid, text: 'keep me' });
    const count = async () => Number((await owner.query('SELECT unsupported_event_count AS c FROM instagram_accounts WHERE ig_user_id=$1', [igA])).rows[0].c);
    const before = await count();
    await unsend(igA, from, mid);
    expect((await stored(A, mid))[0]).toMatchObject({ content_text: 'keep me', deleted_by_customer_at: null });
    expect(await count()).toBe(before + 1);
    expect(await retries()).toEqual([]);
  });

  it('clears the newest message and the list preview; a redelivery changes nothing', async () => {
    const from = next('6'), mid = next('mid-text');
    await deliver(igA, from, { mid, text: 'my secret' });
    expect(await firstMessage((await stored(A, mid))[0].conversation_id)).toBe('my secret');
    const unread = (await chat((await stored(A, mid))[0].conversation_id)).unread_count;
    await unsend(igA, from, mid);
    const [row] = await stored(A, mid);
    expect(row).toMatchObject({ content_text: null, media_url: null, interactive_payload: null });
    // The copy kept for segments (S7c) goes too.
    expect(await firstMessage(row.conversation_id)).toBeNull();
    expect(row.deleted_by_customer_at).toBeInstanceOf(Date);
    expect(await chat(row.conversation_id)).toMatchObject({ last_message_text: DELETED_PREVIEW, unread_count: unread });
    await unsend(igA, from, mid);
    expect((await stored(A, mid))[0].deleted_by_customer_at).toEqual(row.deleted_by_customer_at);
    expect(await retries()).toEqual([]);
  });

  it('clears every attachment of the message, and leaves a newer message and its preview alone', async () => {
    const from = next('6'), mid = next('mid-pics'), later = next('mid-later');
    const image = (name: string) => ({ type: 'image', payload: { url: `https://cdn.example.test/${name}.jpg` } });
    await deliver(igA, from, { mid, text: 'two photos', attachments: [image('a'), image('b')] }, Date.now() - 120_000);
    await deliver(igA, from, { mid: later, text: 'still here' });
    await unsend(igA, from, mid);
    const rows = await stored(A, mid);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ content_text: null, media_url: null });
      expect(row.deleted_by_customer_at).toBeInstanceOf(Date);
    }
    expect((await stored(A, later))[0]).toMatchObject({ content_text: 'still here', deleted_by_customer_at: null });
    expect((await chat(rows[0].conversation_id)).last_message_text).toBe('still here');
  });

  it('never clears for another sender, another workspace, or a message the business sent', async () => {
    const from = next('6'), other = next('6'), mid = next('mid-mine'), ours = next('mid-ours');
    await deliver(igA, from, { mid, text: 'not yours' });
    await deliver(igA, other, { mid: next('mid-other'), text: 'hello' });
    await deliver(igB, from, { mid: next('mid-b'), text: 'hello B' });
    await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,message_id,content_type,content_text) VALUES($1,$2,'agent',$3,'text','from us')",
      [A, (await stored(A, mid))[0].conversation_id, ours]);
    await unsend(igA, other, mid);
    await unsend(igB, from, mid);
    await unsend(igA, from, ours);
    expect((await stored(A, mid))[0]).toMatchObject({ content_text: 'not yours', deleted_by_customer_at: null });
    expect((await stored(A, ours))[0]).toMatchObject({ content_text: 'from us', deleted_by_customer_at: null });
  });

  it('an unsend that comes before its message is tried again until the message is there', async () => {
    const from = next('6'), mid = next('mid-early');
    await unsend(igA, from, mid);
    await unsend(igA, from, mid);
    const queued = await retries();
    expect(queued).toHaveLength(1);
    expect(queued[0].max_attempts).toBe(8);
    const run = (attempts: number) => handleInstagramJob(A, INSTAGRAM_MESSAGE_UNSEND_RETRY_JOB, queued[0].payload, { attempts, maxAttempts: 8 });
    await expect(run(1)).rejects.toThrow('not stored yet');
    await expect(run(8)).resolves.toBeUndefined();
    await deliver(igA, from, { mid, text: 'late arrival' });
    await run(2);
    expect((await stored(A, mid))[0]).toMatchObject({ content_text: null, deleted_by_customer_at: expect.any(Date) });
  });

  it('an old unsend with no message queues nothing', async () => {
    await unsend(igA, next('6'), next('mid-old'), Date.now() - 48 * 60 * 60 * 1000);
    expect(await retries()).toEqual([]);
  });
});
