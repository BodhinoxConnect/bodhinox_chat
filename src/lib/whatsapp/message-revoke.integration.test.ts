// v1.1-r on PostgreSQL: a delete notice (customer "revoke", or a phone-app revoke echo) clears and marks exactly one
// message while WHATSAPP_MESSAGE_DELETE_ENABLED is on, and with the switch off changes nothing the previous release
// did not. Webhooks run through the real worker entry points; only Meta, object storage and outgoing webhooks are fakes.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { mediaObjectUrl } from '@/lib/storage/client';
import { DELETED_PREVIEW } from '@/lib/inbox/deleted-message';

const h = vi.hoisted(() => ({ s3: vi.fn(), hook: vi.fn(), aiTask: vi.fn() }));
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  S3Client: class { send = h.s3; },
}));
vi.mock('@/lib/webhooks/deliver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks/deliver')>()),
  dispatchWebhookEvent: h.hook,
}));
vi.mock('@/lib/ai/task', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/task')>()),
  runAiTask: h.aiTask,
}));

import { processWebhook } from './process-webhook';
import { handleCoexistenceChange } from './coexistence-webhooks';
import { ingestInboundMessage } from './ingest';
import { applyCustomerRevoke, applyPhoneAppRevoke, handleRevokedMediaJob, handleRevokeRetryJob, sweepRevokedMedia } from './message-revoke';
import { resolveInboundIdentity } from './wa-identity';
import { buildConversationContext } from '@/lib/ai/context';
import { readConversationForAssessment } from '@/lib/ai/assess/repo';
import { handleAutoLabelJob } from '@/lib/ai/auto-label';
import { readTranscript } from '@/lib/ai/context-providers/conversation';
import { createAdminClient } from '@/lib/data/admin';
import { saveInboxSettings } from '@/lib/inbox/inbox-settings';
import { requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';
import { runContactErasure } from '@/lib/privacy/contact-erasure';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const seed = String(Date.now()).slice(-8);
const businessDisplay = `1555${seed.slice(-7)}`;
let owner: pg.Client;
let serial = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);
const all = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];
const person = (phone: string, waUserId: string | null = null) =>
  ({ ...resolveInboundIdentity({ from: phone } as never, undefined), waUserId });

async function number(accountId: string, userId: string) {
  const phoneNumberId = `76${seed}${++serial}`;
  const row = await one(
    `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at,coexistence_onboarded_at)
     VALUES($1,$2,$3,$4,$5,$6,'connected',now(),now()) RETURNING id`,
    [accountId, userId, phoneNumberId, `77${seed}${serial}`, encrypt('test-only-token'), encrypt('test-only-verify')]);
  return { id: row.id as string, phoneNumberId };
}
async function chat(accountId: string, userId: string, numberId: string, waUserId: string | null = null, phone = `9195${seed}${++serial}`) {
  const contact = await one('INSERT INTO contacts(account_id,user_id,phone,wa_user_id,name) VALUES($1,$2,$3,$4,$5) RETURNING id', [accountId, userId, phone, waUserId, 'Delete test']);
  const conversation = await one(
    "INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status,unread_count,last_message_text) VALUES($1,$2,$3,$4,'open',2,'newest') RETURNING id",
    [accountId, userId, contact.id, numberId]);
  return { id: conversation.id as string, phone };
}
let minute = 0;
async function message(accountId: string, conversationId: string, sender: 'customer' | 'agent' | 'bot', over: Record<string, unknown> = {}) {
  const row = { message_id: `wamid.mr${seed}${++serial}`, content_type: 'text', content_text: `secret ${serial}`, media_url: null, media_type: null, interactive_payload: null, ...over };
  const saved = await one(
    `INSERT INTO messages(account_id,conversation_id,sender_type,message_id,content_type,content_text,media_url,media_type,interactive_payload,status,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'delivered',now() - interval '2 hours' + $10 * interval '1 minute') RETURNING id`,
    [accountId, conversationId, sender, row.message_id, row.content_type, row.content_text, row.media_url, row.media_type, row.interactive_payload, ++minute]);
  return { id: saved.id as string, wamid: row.message_id as string };
}
const messageRow = (id: string) => one('SELECT * FROM messages WHERE id=$1', [id]);
const chatRow = (id: string) => one('SELECT * FROM conversations WHERE id=$1', [id]);
const jobs = (accountId: string) => all('SELECT type, payload, dedupe_key FROM jobs WHERE tenant_id=$1 ORDER BY dedupe_key', [accountId]);
const second = (offsetMs: number) => String(Math.floor((Date.now() + offsetMs) / 1000));

const customerDelete = (phoneNumberId: string, from: string, original: unknown) => ({
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId, display_phone_number: businessDisplay },
    contacts: [{ wa_id: from, profile: { name: 'Delete test' } }],
    messages: [{ from, id: `wamid.rv${seed}${++serial}`, timestamp: second(-60_000), type: 'revoke', revoke: { original_message_id: original } }],
  } }] }],
}) as unknown as Parameters<typeof processWebhook>[0];
const phoneAppDelete = (phoneNumberId: string, original: string, to?: string, field = 'smb_message_echoes') => handleCoexistenceChange({
  accountId: A, phoneNumberId, field,
  value: { messaging_product: 'whatsapp', metadata: { display_phone_number: businessDisplay },
    message_echoes: [{ from: businessDisplay, ...(to ? { to } : {}), id: `wamid.rv${seed}${++serial}`, timestamp: second(-60_000), type: 'revoke', revoke: { original_message_id: original } }] },
}, async () => { throw new Error('a delete must not resolve a contact'); });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('deleted messages on PostgreSQL (v1.1-r)', { timeout: 120_000 }, () => {
  let n: { id: string; phoneNumberId: string };
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Delete test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Delete A',$2),($3,'Delete B',$4)", [A, userA, B, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, userA, B, userB]);
    n = await number(A, userA);
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'https://storage.invalid');
    await q("DELETE FROM whatsapp_unroutable_webhooks WHERE event='REVOKE_NOT_MATCHED'");
    h.s3.mockReset().mockResolvedValue({});
    h.hook.mockReset().mockResolvedValue(undefined);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it.each(['', 'false', 'TRUE', '1'])('switch %j: a customer delete and a phone-app delete erase, mark and hide nothing', async (value) => {
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', value);
    const c = await chat(A, userA, n.id);
    const mine = await message(A, c.id, 'agent');
    const theirs = await message(A, c.id, 'customer', { content_type: 'image', media_url: mediaObjectUrl('chat-media', `account-${A}/inbound/off${serial}.jpg`), media_type: 'image/jpeg' });
    const before = [await messageRow(mine.id), await messageRow(theirs.id)];

    expect(await phoneAppDelete(n.phoneNumberId, mine.wamid, c.phone)).toMatchObject({ handled: true, messages: 0 });
    expect(await chatRow(c.id)).toMatchObject({ last_message_text: 'newest', unread_count: 2 });
    await processWebhook(customerDelete(n.phoneNumberId, c.phone, theirs.wamid));

    expect([await messageRow(mine.id), await messageRow(theirs.id)]).toEqual(before);
    // As in the previous release: the notice itself is stored as an unsupported customer message.
    const rows = await all('SELECT content_text FROM messages WHERE conversation_id=$1 ORDER BY created_at', [c.id]);
    expect(rows).toHaveLength(3);
    expect(rows[2].content_text).toBe('[Unsupported message type: revoke]');
    expect(await chatRow(c.id)).toMatchObject({ unread_count: 3 });
    expect((await jobs(A)).map((job) => job.type)).not.toContain('whatsapp.revoked_media_delete');
    // A media job left from when the switch was on erases nothing either.
    await handleRevokedMediaJob(A, { bucket: 'chat-media', key: `account-${A}/inbound/any.jpg` });
    expect(h.s3).not.toHaveBeenCalled();
  });

  it('clears and marks exactly the deleted customer message, with no alert, job, webhook or new row', async () => {
    const c = await chat(A, userA, n.id);
    const first = await message(A, c.id, 'customer', { content_type: 'interactive', interactive_payload: JSON.stringify({ kind: 'order' }) });
    const last = await message(A, c.id, 'agent');
    const other = await messageRow(last.id);
    await processWebhook(customerDelete(n.phoneNumberId, c.phone, first.wamid));

    const row = await messageRow(first.id);
    expect(row).toMatchObject({ content_text: null, media_url: null, media_type: null, interactive_payload: null, content_type: 'interactive', status: 'delivered', deleted_in_phone_app_at: null });
    expect(Math.abs(row.deleted_by_customer_at.getTime() - (Date.now() - 60_000))).toBeLessThan(20_000);
    expect(await messageRow(last.id)).toEqual(other);
    expect(await all('SELECT id FROM messages WHERE conversation_id=$1', [c.id])).toHaveLength(2);
    // Not the newest message: the preview stays.
    expect(await chatRow(c.id)).toMatchObject({ last_message_text: 'newest', unread_count: 2, status: 'open', assigned_agent_id: null });
    expect(await jobs(A)).toEqual([]);
    expect(await all('SELECT id FROM notifications WHERE account_id=$1', [A])).toEqual([]);
    expect(h.hook).not.toHaveBeenCalled();

    // Realtime sends the whole row, nulls included, so an open chat turns into the notice.
    const event = await one("SELECT payload FROM outbox_events WHERE account_id=$1 AND event_type='messages.UPDATE' AND payload->'new'->>'id'=$2", [A, first.id]);
    expect(event.payload.new).toMatchObject({ content_text: null, media_url: null, interactive_payload: null });
    expect(event.payload.new.deleted_by_customer_at).toBeTruthy();
  });

  it('a redelivery writes nothing', async () => {
    const c = await chat(A, userA, n.id);
    const m = await message(A, c.id, 'customer', { media_url: mediaObjectUrl('chat-media', `account-${A}/inbound/re.jpg`) });
    const input = { accountId: A, whatsappConfigId: n.id, originalMessageId: m.wamid, identity: person(c.phone), at: null };
    expect(await applyCustomerRevoke(input)).toBe('tombstoned');
    const before = [await messageRow(m.id), await chatRow(c.id), await jobs(A)];
    expect(await applyCustomerRevoke({ ...input, at: new Date(0) })).toBe('already');
    expect([await messageRow(m.id), await chatRow(c.id), await jobs(A)]).toEqual(before);
  });

  it('never touches another workspace, another number, another person or the other side of the chat', async () => {
    const wamid = `wamid.shared${seed}`;
    const nB = await number(B, userB), n2 = await number(A, userA);
    const cB = await chat(B, userB, nB.id), c2 = await chat(A, userA, n2.id), c = await chat(A, userA, n.id);
    const inB = await message(B, cB.id, 'customer', { message_id: wamid });
    const onOther = await message(A, c2.id, 'customer', { message_id: wamid });
    const business = await message(A, c.id, 'agent');
    const customer = await message(A, c.id, 'customer');
    const ids = [inB, onOther, business, customer].map((m) => m.id);
    const before = await Promise.all(ids.map(messageRow));
    const call = (over: object) => ({ accountId: A, whatsappConfigId: n.id, originalMessageId: wamid, identity: person(c.phone), at: null, ...over });

    expect(await applyCustomerRevoke(call({}))).toBe('not_found');
    expect(await applyCustomerRevoke(call({ identity: person(cB.phone) }))).toBe('not_found');
    expect(await applyCustomerRevoke(call({ whatsappConfigId: nB.id, identity: person(cB.phone) }))).toBe('not_found');
    expect(await applyCustomerRevoke(call({ originalMessageId: customer.wamid, identity: person(c2.phone) }))).toBe('not_found');
    expect(await applyCustomerRevoke(call({ originalMessageId: business.wamid }))).toBe('not_found');
    expect(await applyPhoneAppRevoke(call({ originalMessageId: customer.wamid }))).toBe('not_found');
    expect(await applyPhoneAppRevoke(call({ originalMessageId: business.wamid, identity: person(c2.phone) }))).toBe('not_found');
    for (const bad of [undefined, 7, '', "x' OR 1=1", 'a'.repeat(257)]) expect(await applyCustomerRevoke(call({ originalMessageId: bad }))).toBe('not_found');
    expect(await Promise.all(ids.map(messageRow))).toEqual(before);
  });

  it('matches a customer without a phone number by WhatsApp user id only: two blank numbers are not a match', async () => {
    const c = await chat(A, userA, n.id, `IN.${seed}1`, '');
    const m = await message(A, c.id, 'customer');
    const input = { accountId: A, whatsappConfigId: n.id, originalMessageId: m.wamid, at: null };
    expect(await applyCustomerRevoke({ ...input, identity: person('', `IN.${seed}2`) })).toBe('not_found');
    expect(await applyCustomerRevoke({ ...input, identity: person('', `IN.${seed}1`) })).toBe('tombstoned');
  });

  it('changes the list preview only for the newest message', async () => {
    const c = await chat(A, userA, n.id);
    const m = await message(A, c.id, 'customer');
    await processWebhook(customerDelete(n.phoneNumberId, c.phone, m.wamid));
    expect(await chatRow(c.id)).toMatchObject({ last_message_text: DELETED_PREVIEW, unread_count: 2 });
  });

  it('queues one delete for a stored customer file, none for a Meta link, and rolls back with the message', async () => {
    const c = await chat(A, userA, n.id);
    const key = `account-${A}/inbound/q r+${serial}.jpg`;
    const storedFile = await message(A, c.id, 'customer', { content_type: 'image', media_url: mediaObjectUrl('chat-media', key), media_type: 'image/jpeg' });
    const proxied = await message(A, c.id, 'customer', { content_type: 'image', media_url: '/api/whatsapp/media/123' });
    const input = { accountId: A, whatsappConfigId: n.id, identity: person(c.phone), at: null };

    await q(`CREATE FUNCTION mr_fail_${seed}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='whatsapp.revoked_media_delete' AND NEW.tenant_id='${A}' THEN RAISE EXCEPTION 'test'; END IF; RETURN NEW; END $$`);
    await q(`CREATE TRIGGER mr_fail_${seed} BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION mr_fail_${seed}()`);
    try {
      await expect(applyCustomerRevoke({ ...input, originalMessageId: storedFile.wamid })).rejects.toThrow();
    } finally {
      await q(`DROP TRIGGER mr_fail_${seed} ON jobs`);
      await q(`DROP FUNCTION mr_fail_${seed}()`);
    }
    expect(await messageRow(storedFile.id)).toMatchObject({ deleted_by_customer_at: null, media_type: 'image/jpeg' });

    expect(await applyCustomerRevoke({ ...input, originalMessageId: storedFile.wamid })).toBe('tombstoned');
    expect(await applyCustomerRevoke({ ...input, originalMessageId: proxied.wamid })).toBe('tombstoned');
    expect(await jobs(A)).toEqual([{ type: 'whatsapp.revoked_media_delete', payload: { bucket: 'chat-media', key }, dedupe_key: `revoked-media:${A}:${storedFile.id}` }]);
  });

  it('deletes the stored file once nothing uses it, and refuses anything else', async () => {
    const c = await chat(A, userA, n.id);
    const object = async (name: string, inLibrary = false) => {
      const key = `account-${A}/inbound/${name}${seed}.jpg`;
      await q("INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,in_library) VALUES($1,'chat-media',$2,'image/jpeg',10,$3)", [A, key, inLibrary]);
      return key;
    };
    const exists = async (key: string) => (await all('SELECT 1 FROM media_objects WHERE account_id=$1 AND object_key=$2', [A, key])).length === 1;
    const free = await object('free'), library = await object('library', true), carried = await object('carried');
    await message(A, c.id, 'customer', { content_type: 'image', media_url: mediaObjectUrl('chat-media', carried) });

    for (const payload of [{ bucket: 'chat-media', key: library }, { bucket: 'chat-media', key: carried }, { bucket: 'flow-media', key: free }, { bucket: 'chat-media', key: 'x'.repeat(1025) }, {}])
      await handleRevokedMediaJob(A, payload);
    await handleRevokedMediaJob(B, { bucket: 'chat-media', key: free });
    vi.stubEnv('S3_BUCKET', '');
    await handleRevokedMediaJob(A, { bucket: 'chat-media', key: free });
    vi.stubEnv('S3_BUCKET', 'test');
    expect(h.s3).not.toHaveBeenCalled();
    expect(await Promise.all([free, library, carried].map(exists))).toEqual([true, true, true]);

    await handleRevokedMediaJob(A, { bucket: 'chat-media', key: free });
    await handleRevokedMediaJob(A, { bucket: 'chat-media', key: free });
    expect(h.s3).toHaveBeenCalledTimes(1);
    expect(h.s3.mock.calls[0][0].input).toMatchObject({ Key: `${A}/chat-media/${free}` });
    expect(await exists(free)).toBe(false);
  });

  it('a phone-app delete marks the team message, starts no AI pause and keeps the business file', async () => {
    const c = await chat(A, userA, n.id);
    const m = await message(A, c.id, 'agent', { content_type: 'image', media_url: mediaObjectUrl('chat-media', `account-${A}/out.jpg`) });
    const noRecipient = await message(A, c.id, 'bot');
    expect(await phoneAppDelete(n.phoneNumberId, m.wamid, c.phone)).toMatchObject({ handled: true, messages: 0 });
    expect(await phoneAppDelete(n.phoneNumberId, noRecipient.wamid)).toMatchObject({ handled: true, messages: 0 });
    for (const id of [m.id, noRecipient.id]) {
      const row = await messageRow(id);
      expect(row).toMatchObject({ content_text: null, media_url: null, deleted_by_customer_at: null });
      expect(row.deleted_in_phone_app_at).toBeInstanceOf(Date);
    }
    expect(await chatRow(c.id)).toMatchObject({ phone_app_reply_at: null, phone_app_paused_until: null, bot_paused: false, last_message_text: DELETED_PREVIEW });
    expect(await jobs(A)).toEqual([]);
  });

  it('ignores a delete inside imported history', async () => {
    const c = await chat(A, userA, n.id);
    const m = await message(A, c.id, 'agent');
    const before = await messageRow(m.id);
    await phoneAppDelete(n.phoneNumberId, m.wamid, c.phone, 'history').catch(() => undefined);
    expect(await messageRow(m.id)).toEqual(before);
  });

  it('a history media chunk never puts the content back on a deleted message', async () => {
    const c = await chat(A, userA, n.id);
    const wamid = `wamid.hist${seed}`;
    const history = (over: object) => handleCoexistenceChange({ accountId: A, phoneNumberId: n.phoneNumberId, field: 'history', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: businessDisplay },
      message_echoes: [{ from: c.phone, to: businessDisplay, id: wamid, timestamp: second(-3_600_000), ...over }],
    } }, async () => (await one('SELECT contact_id FROM conversations WHERE id=$1', [c.id])).contact_id as string);
    const placeholder = await message(A, c.id, 'customer', { message_id: wamid, content_type: 'document', content_text: 'caption' });
    const control = await message(A, c.id, 'customer', { content_type: 'document', content_text: null });
    await q("UPDATE messages SET coexistence_origin='history' WHERE id=ANY($1::uuid[])", [[placeholder.id, control.id]]);
    await processWebhook(customerDelete(n.phoneNumberId, c.phone, wamid));
    const image = { type: 'image', image: { id: '7001', mime_type: 'image/jpeg', caption: 'secret' } };
    await history(image);
    await history({ ...image, id: control.wamid });
    const row = await messageRow(placeholder.id);
    expect(row).toMatchObject({ content_type: 'document', content_text: null, media_url: null, media_type: null });
    expect(row.deleted_by_customer_at).toBeInstanceOf(Date);
    expect(await messageRow(control.id)).toMatchObject({ content_type: 'image', media_url: '/api/whatsapp/media/7001' });
  });

  const unmatched = async (field: string) =>
    (await one("SELECT COALESCE(sum(hits),0)::int AS hits FROM whatsapp_unroutable_webhooks WHERE event='REVOKE_NOT_MATCHED' AND field=$1", [field])).hits;

  it('a notice that comes before its message is tried again and clears it then', async () => {
    const c = await chat(A, userA, n.id);
    const theirs = `wamid.early${seed}`, ours = `wamid.earlyecho${seed}`;
    const notice = customerDelete(n.phoneNumberId, c.phone, theirs);
    await processWebhook(notice);
    await processWebhook(notice);
    await phoneAppDelete(n.phoneNumberId, ours, c.phone);
    const queued = await all('SELECT type, payload, dedupe_key, max_attempts, run_at > now() AS later FROM jobs WHERE tenant_id=$1 ORDER BY dedupe_key', [A]);
    expect(queued).toHaveLength(2);
    expect(queued).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'whatsapp.message_revoke_retry', max_attempts: 8, later: true, dedupe_key: `revoke-retry:${A}:${n.id}:customer:${theirs}` }),
      expect.objectContaining({ type: 'whatsapp.message_revoke_retry', dedupe_key: `revoke-retry:${A}:${n.id}:business:${ours}` })]));
    for (const job of queued) await expect(handleRevokeRetryJob(A, job.payload, false)).rejects.toThrow('not stored yet');

    const photo = await message(A, c.id, 'customer', { message_id: theirs, content_type: 'image', media_url: '/api/whatsapp/media/1' });
    const reply = await message(A, c.id, 'agent', { message_id: ours });
    // Another workspace's job, and the switch off, change nothing.
    for (const job of queued) await handleRevokeRetryJob(B, job.payload, true);
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', '');
    for (const job of queued) await handleRevokeRetryJob(A, job.payload, false);
    expect((await messageRow(photo.id)).deleted_by_customer_at).toBeNull();
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    for (const job of queued) await handleRevokeRetryJob(A, job.payload, false);
    const cleared = await messageRow(photo.id);
    expect(cleared).toMatchObject({ content_text: null, media_url: null });
    // The time of the notice, not of the retry.
    expect(Math.abs(cleared.deleted_by_customer_at.getTime() - (Date.now() - 60_000))).toBeLessThan(20_000);
    expect((await messageRow(reply.id)).deleted_in_phone_app_at).toBeInstanceOf(Date);
  });

  it('counts a notice that never matches: after the last attempt, or at once when it is old or names no usable message', async () => {
    const c = await chat(A, userA, n.id);
    const input = { accountId: A, whatsappConfigId: n.id, identity: person(c.phone), at: new Date() };
    await applyCustomerRevoke({ ...input, originalMessageId: `wamid.never${seed}` });
    expect(await unmatched('messages')).toBe(0);
    const [job] = await jobs(A);
    await handleRevokeRetryJob(A, job.payload, true);
    expect(await unmatched('messages')).toBe(1);
    await applyCustomerRevoke({ ...input, originalMessageId: undefined });
    await applyCustomerRevoke({ ...input, originalMessageId: `wamid.old${seed}`, at: new Date(Date.now() - 25 * 3_600_000) });
    await applyPhoneAppRevoke({ ...input, originalMessageId: undefined });
    expect([await unmatched('messages'), await unmatched('smb_message_echoes')]).toEqual([3, 1]);
    expect(await jobs(A)).toHaveLength(1);
  });

  it('handles a notice for a number that is not on the phone app the same way', async () => {
    const plain = await number(A, userA);
    await q('UPDATE whatsapp_config SET coexistence_onboarded_at=NULL WHERE id=$1', [plain.id]);
    const c = await chat(A, userA, plain.id);
    const m = await message(A, c.id, 'customer');
    await processWebhook(customerDelete(plain.phoneNumberId, c.phone, m.wamid));
    expect((await messageRow(m.id)).deleted_by_customer_at).toBeInstanceOf(Date);
  });

  it('marks the stored file with the message, and the hourly sweep removes one its job missed', async () => {
    const c = await chat(A, userA, n.id);
    const file = async (name: string, inLibrary = false) => {
      const key = `account-${A}/inbound/${name}${seed}.jpg`;
      await q("INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,in_library) VALUES($1,'chat-media',$2,'image/jpeg',10,$3)", [A, key, inLibrary]);
      return key;
    };
    const stored = async (key: string) => one('SELECT deleted_at FROM media_objects WHERE account_id=$1 AND object_key=$2', [A, key]);
    const missed = await file('missed'), library = await file('kept-library', true), shared = await file('shared');
    const sent = [];
    for (const key of [missed, library, shared]) sent.push(await message(A, c.id, 'customer', { content_type: 'image', media_url: mediaObjectUrl('chat-media', key) }));
    await message(A, c.id, 'customer', { content_type: 'image', media_url: mediaObjectUrl('chat-media', shared) });
    for (const m of sent) await processWebhook(customerDelete(n.phoneNumberId, c.phone, m.wamid));
    expect((await stored(missed)).deleted_at).toBeInstanceOf(Date);
    expect([await stored(library), await stored(shared)]).toEqual([{ deleted_at: null }, { deleted_at: null }]);

    expect(await sweepRevokedMedia(A)).toBe(0); // its own job goes first
    await q("UPDATE media_objects SET deleted_at=now() - interval '2 hours' WHERE account_id=$1 AND object_key=$2", [A, missed]);
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', '');
    expect(await sweepRevokedMedia(A)).toBe(0);
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    expect(await sweepRevokedMedia(B)).toBe(0);
    h.s3.mockRejectedValueOnce(new Error('storage down'));
    await expect(sweepRevokedMedia(A)).rejects.toThrow();
    expect(await stored(missed)).toBeDefined();
    expect(await sweepRevokedMedia(A)).toBe(1);
    expect(await stored(missed)).toBeUndefined();
    expect(await stored(library)).toBeDefined();
  });

  describe('a file that was forwarded before the customer deleted it (A01)', () => {
    const exists = async (key: string) => (await all('SELECT 1 FROM media_objects WHERE account_id=$1 AND object_key=$2', [A, key])).length === 1;
    /** The customer's photo, `copies` forwarded copies in other chats, and the customer's delete, whose own job finds it in use. */
    async function deletedAfterForward(name: string, copies: number) {
      const key = `account-${A}/inbound/${name}${seed}.jpg`;
      await q("INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,'chat-media',$2,'image/jpeg',10)", [A, key]);
      const media = { content_type: 'image', media_url: mediaObjectUrl('chat-media', key) };
      const from = await chat(A, userA, n.id), sent = await message(A, from.id, 'customer', media);
      const to = [];
      for (let i = 0; i < copies; i++) {
        const c = await chat(A, userA, n.id);
        to.push({ ...c, copy: await message(A, c.id, 'agent', media) });
      }
      await processWebhook(customerDelete(n.phoneNumberId, from.phone, sent.wamid));
      await handleRevokedMediaJob(A, { bucket: 'chat-media', key });
      expect(await sweepRevokedMedia(A)).toBe(0);
      expect(await exists(key)).toBe(true);
      return { key, to, from };
    }
    const contactOf = async (c: string) => (await one('SELECT contact_id::text AS id FROM conversations WHERE id=$1', [c])).id as string;

    it('goes with the last copy, deleted in the phone app or with its contact', async () => {
      const f = await deletedAfterForward('lastcopy', 2);
      await phoneAppDelete(n.phoneNumberId, f.to[0].copy.wamid, f.to[0].phone);
      expect(await sweepRevokedMedia(A)).toBe(0);
      await q('DELETE FROM contacts WHERE id=$1', [await contactOf(f.to[1].id)]);
      expect(await sweepRevokedMedia(B)).toBe(0);
      expect(await exists(f.key)).toBe(true);
      expect(await sweepRevokedMedia(A)).toBe(1);
      expect(await exists(f.key)).toBe(false);
      expect(h.s3.mock.calls.at(-1)![0].input).toMatchObject({ Key: `${A}/chat-media/${f.key}` });
    });

    it('goes with the last copy, also after the customer’s own chat was deleted (A01 225)', async () => {
      const f = await deletedAfterForward('chatgone', 1);
      await requestChatDelete({ accountId: A, userId: userA, role: 'owner' }, f.from.id, 'delete');
      const job = await one("SELECT id::text, payload FROM jobs WHERE tenant_id=$1 AND type='inbox.chat_delete' AND status='pending' AND payload->>'conversationId'=$2", [A, f.from.id]);
      expect(await runChatDelete(A, job.payload, job.id)).toBe('deleted');
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='inbox.chat_delete'", [A]);
      expect(await sweepRevokedMedia(A)).toBe(0);
      await phoneAppDelete(n.phoneNumberId, f.to[0].copy.wamid, f.to[0].phone);
      expect(await exists(f.key)).toBe(true);
      expect(await sweepRevokedMedia(A)).toBe(1);
      expect(await exists(f.key)).toBe(false);
    });

    it('goes when both contacts with a copy are erased at the same time', async () => {
      const f = await deletedAfterForward('together', 2);
      const contacts = [await contactOf(f.to[0].id), await contactOf(f.to[1].id)];
      // Both jobs have looked for files before either deletes its contact, so each leaves the file to the other one.
      await q('BEGIN');
      let erased: Promise<Awaited<ReturnType<typeof runContactErasure>>[]>;
      try {
        await q('SELECT 1 FROM contacts WHERE id=ANY($1::uuid[]) FOR UPDATE', [contacts]);
        erased = Promise.all(contacts.map((contactId) => runContactErasure(A, { contactId })));
        erased.catch(() => undefined);
        await vi.waitFor(async () => expect((await one('SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))')).n).toBe(2), { timeout: 4000 });
      } finally { await q('COMMIT'); }
      expect((await erased).map((counts) => [counts?.contacts, counts?.mediaFiles])).toEqual([[1, 0], [1, 0]]);
      expect(await exists(f.key)).toBe(true);
      expect(await sweepRevokedMedia(A)).toBe(1);
      expect(await exists(f.key)).toBe(false);
    });

    it('stays while a member uses it elsewhere, and does not hold back others', async () => {
      const f = await deletedAfterForward('used', 1), other = await deletedAfterForward('free', 1);
      for (const c of [f, other]) await q('DELETE FROM contacts WHERE id=$1', [await contactOf(c.to[0].id)]);
      const url = mediaObjectUrl('chat-media', f.key);
      const template = await one("INSERT INTO message_templates(account_id,user_id,name,body_text,header_media_url) VALUES($1,$2,$3,'Hi',$4) RETURNING id", [A, userA, `revoke_${seed}`, url]);
      expect(await sweepRevokedMedia(A)).toBe(1);
      expect([await exists(f.key), await exists(other.key)]).toEqual([true, false]);
      await q('DELETE FROM message_templates WHERE id=$1', [template.id]);
      const waiting = await one("INSERT INTO broadcasts(account_id,user_id,name,template_name,awaiting_header_media_url) VALUES($1,$2,'Waiting','t',$3) RETURNING id", [A, userA, url]);
      expect(await sweepRevokedMedia(A)).toBe(0);
      await q('DELETE FROM broadcasts WHERE id=$1', [waiting.id]);
      expect(await sweepRevokedMedia(A)).toBe(1);
      expect(await exists(f.key)).toBe(false);
    });
  });

  it('leaves deleted messages out of what the AI reads, without using up a slot', async () => {
    const c = await chat(A, userA, n.id);
    await message(A, c.id, 'customer', { content_text: 'older question' });
    const gone = await message(A, c.id, 'customer', { content_text: 'gone' });
    await message(A, c.id, 'customer', { content_text: 'newer question' });
    await processWebhook(customerDelete(n.phoneNumberId, c.phone, gone.wamid));
    const texts = await withJobScope({ accountId: A, userId: userA, role: 'owner' }, async () =>
      (await buildConversationContext(createAdminClient({ accountId: A, role: 'owner' }), c.id, 2)).map((m) => m.content));
    expect(texts).toEqual(['older question', 'newer question']);
    const transcript = await withTenant({ accountId: A, role: 'owner' }, (tx) => readTranscript(tx, A, c.id, 2), getWorkerPrisma());
    expect(transcript?.messages.map((m) => m.text)).toEqual(['older question', 'newer question']);
  });

  describe('keeping what customers delete (left-c)', () => {
    const keep = (accountId: string, on: boolean) => q(`INSERT INTO workspace_inbox_settings(account_id,keep_customer_deleted_messages) VALUES($1,$2)
      ON CONFLICT(account_id) DO UPDATE SET keep_customer_deleted_messages=EXCLUDED.keep_customer_deleted_messages`, [accountId, on]);
    afterEach(() => q('DELETE FROM workspace_inbox_settings WHERE account_id=ANY($1::uuid[])', [[A, B]]));
    const photo = async (c: { id: string }) => {
      const m = await message(A, c.id, 'customer', { content_type: 'image', media_type: 'image/jpeg', interactive_payload: JSON.stringify({ kind: 'order' }),
        media_url: mediaObjectUrl('chat-media', `account-${A}/inbound/keep${serial}.jpg`) });
      await q("INSERT INTO message_transcripts(account_id,message_id,status,text) VALUES($1,$2,'ready','spoken words')", [A, m.id]);
      return m;
    };
    const transcripts = async (id: string) => (await all('SELECT 1 FROM message_transcripts WHERE message_id=$1', [id])).length;
    const revoke = (c: { phone: string }, wamid: string) =>
      applyCustomerRevoke({ accountId: A, whatsappConfigId: n.id, identity: person(c.phone), originalMessageId: wamid, at: null });

    it('off (the default, also with another workspace keeping): the message, its transcript and its file go', async () => {
      await keep(B, true);
      const c = await chat(A, userA, n.id);
      const m = await photo(c);
      expect(await revoke(c, m.wamid)).toBe('tombstoned');
      expect(await messageRow(m.id)).toMatchObject({ content_text: null, media_url: null, interactive_payload: null });
      expect(await transcripts(m.id)).toBe(0);
      expect((await jobs(A)).map((job) => job.type)).toEqual(['whatsapp.revoked_media_delete']);
      expect((await chatRow(c.id)).last_message_text).toBe(DELETED_PREVIEW);
    });

    it('on: the message is only marked; a repeat changes nothing and erasing later does not reach back', async () => {
      await keep(A, true);
      const c = await chat(A, userA, n.id);
      const m = await photo(c);
      const before = await messageRow(m.id);
      expect(await revoke(c, m.wamid)).toBe('tombstoned');
      const marked = await messageRow(m.id);
      expect(marked).toEqual({ ...before, deleted_by_customer_at: expect.any(Date) });
      expect(await transcripts(m.id)).toBe(1);
      expect(await jobs(A)).toEqual([]);
      expect((await chatRow(c.id)).last_message_text).toBe('newest');
      await keep(A, false);
      expect(await revoke(c, m.wamid)).toBe('already');
      expect(await messageRow(m.id)).toEqual(marked);
    });

    it.each([[false, null], [true, 'SHIRT-1']])('keeping %j: the product a customer asked about (v3.0-h) goes or stays with the message', async (on, left) => {
      await keep(A, on);
      const c = await chat(A, userA, n.id);
      const { contact_id: contactId } = await chatRow(c.id);
      const metaMessageId = `wamid.product${seed}${++serial}`;
      const { messageId } = await ingestInboundMessage({
        accountId: A, userId: userA, contactId, conversationId: c.id, metaMessageId, contentType: 'text', contentText: 'Is this available?',
        mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(), wasContactCreated: false,
        wasConversationCreated: false, whatsappConfigId: n.id, referredProductRetailerId: 'SHIRT-1',
      });
      expect(await messageRow(messageId)).toMatchObject({ referred_product_retailer_id: 'SHIRT-1' });
      expect(await revoke(c, metaMessageId)).toBe('tombstoned');
      expect(await messageRow(messageId)).toMatchObject({ referred_product_retailer_id: left, deleted_by_customer_at: expect.any(Date) });
      const event = await one("SELECT payload FROM outbox_events WHERE account_id=$1 AND event_type='messages.UPDATE' AND payload->'new'->>'id'=$2 ORDER BY id DESC LIMIT 1", [A, messageId]);
      expect(event.payload.new).toMatchObject({ referred_product_retailer_id: left });
    });

    it('on: a kept message is still left out of what the AI reads', async () => {
      await keep(A, true);
      const c = await chat(A, userA, n.id);
      await message(A, c.id, 'customer', { content_text: 'older question' });
      const gone = await message(A, c.id, 'customer', { content_text: 'kept but deleted' });
      await processWebhook(customerDelete(n.phoneNumberId, c.phone, gone.wamid));
      expect(await messageRow(gone.id)).toMatchObject({ content_text: 'kept but deleted', deleted_by_customer_at: expect.any(Date) });
      const texts = await withJobScope({ accountId: A, userId: userA, role: 'owner' }, async () =>
        (await buildConversationContext(createAdminClient({ accountId: A, role: 'owner' }), c.id, 5)).map((m) => m.content));
      expect(texts).toEqual(['older question']);
      const transcript = await withTenant({ accountId: A, role: 'owner' }, (tx) => readTranscript(tx, A, c.id, 5), getWorkerPrisma());
      expect(transcript?.messages.map((m) => m.text)).toEqual(['older question']);
      const assessed = await withTenant({ accountId: A, role: 'owner' }, (tx) => readConversationForAssessment(tx, A, c.id, 20), getWorkerPrisma());
      expect(assessed?.messages.map((m) => m.text)).toEqual(['older question']);
      // The auto-label job's prompt: everything it hands to the model.
      await q('INSERT INTO ai_workspace_settings(account_id,labelling_enabled) VALUES($1,true) ON CONFLICT(account_id) DO UPDATE SET labelling_enabled=true', [A]);
      await q("INSERT INTO conversation_labels(account_id,name) VALUES($1,'Pricing')", [A]);
      h.aiTask.mockReset().mockResolvedValue({ ok: false, reason: 'test' });
      await handleAutoLabelJob(A, { conversationId: c.id });
      expect(h.aiTask).toHaveBeenCalledTimes(1);
      expect(h.aiTask.mock.calls[0][0].untrusted).toEqual([expect.objectContaining({ text: 'older question' })]);
    });

    it('on: a phone-app delete of our own message still erases it', async () => {
      await keep(A, true);
      const c = await chat(A, userA, n.id);
      const m = await message(A, c.id, 'agent');
      await phoneAppDelete(n.phoneNumberId, m.wamid, c.phone);
      expect(await messageRow(m.id)).toMatchObject({ content_text: null, deleted_in_phone_app_at: expect.any(Date) });
    });

    it('is saved by an admin of the workspace only', async () => {
      const input = { timezone: 'UTC', working_hours: {}, away_message_enabled: false, away_message: null, auto_resolve_after_hours: null,
        sla_first_response_minutes: 30, keep_customer_deleted_messages: true };
      expect((await saveInboxSettings({ accountId: A, userId: userA, role: 'owner' }, input)).keep_customer_deleted_messages).toBe(true);
      // Left out, it stays as it is; the other workspace is untouched.
      const { keep_customer_deleted_messages: _keep, ...without } = input;
      void _keep;
      expect((await saveInboxSettings({ accountId: A, userId: userA, role: 'owner' }, without)).keep_customer_deleted_messages).toBe(true);
      expect(await all('SELECT 1 FROM workspace_inbox_settings WHERE account_id=$1', [B])).toEqual([]);
    });
  });

  it('the database refuses a mark on the wrong side of the chat', async () => {
    const c = await chat(A, userA, n.id);
    const agent = await message(A, c.id, 'agent'), customer = await message(A, c.id, 'customer');
    await expect(q('UPDATE messages SET deleted_by_customer_at=now() WHERE id=$1', [agent.id])).rejects.toMatchObject({ constraint: 'messages_deleted_by_customer_check' });
    await expect(q('UPDATE messages SET deleted_in_phone_app_at=now() WHERE id=$1', [customer.id])).rejects.toMatchObject({ constraint: 'messages_deleted_in_phone_app_check' });
  });
});
