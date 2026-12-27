// Edited messages (A04 249) on PostgreSQL. Edits run through the real webhook processing of both channels; Meta is never called.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';

const h = vi.hoisted(() => ({ hook: vi.fn(async () => {}), stop: vi.fn(async (record: () => Promise<void>) => record()) }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.hook }));
/** h.stop: what happens around the moment an edit's opt-out is recorded. */
vi.mock('@/lib/whatsapp/inbound-actions', async (original) => {
  const real = await original<typeof import('@/lib/whatsapp/inbound-actions')>();
  return { ...real, recordEditedStop: (...args: Parameters<typeof real.recordEditedStop>) => h.stop(() => real.recordEditedStop(...args)) };
});

import { finishJob, claimJob, type Job } from '@/lib/jobs/queue';
import { setInstagramConsentByMember } from '@/lib/contacts/instagram-member-consent';
import { setWhatsAppConsent } from '@/lib/contacts/whatsapp-consent';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { persistInstagramWebhook } from '@/lib/instagram/webhook';
import { processInstagramWebhookJob } from '@/lib/instagram/process-webhook';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { DELETED_PREVIEW } from './deleted-message';
import { HIDDEN_PREVIEW } from './hidden-message';
import { requestChatDelete } from './chat-delete-job';
import { handleMessageEditRetryJob, MESSAGE_EDIT_RETRY_JOB } from './message-edit';
import { parseInboxSearchParams, searchInboxMessages } from './search';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const seed = String(Date.now()).slice(-7);
const igA = `84${seed}01`, igB = `85${seed}02`;
let owner: pg.Client;
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(3, '0')}`;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
const one = async (sql: string, values: unknown[] = []) => (await q(sql, values))[0];
/** Seconds before the start of this file, as WhatsApp's clock gives it: the same number gives the same time, so a repeat is one. */
const START = Math.floor(Date.now() / 1000);
const ago = (seconds: number) => String(START - seconds);

interface Line { id: string; phoneNumberId: string }
let a1: Line, a2: Line, b1: Line;
async function line(accountId: string, userId: string): Promise<Line> {
  const phoneNumberId = next('76');
  const row = await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at,coexistence_onboarded_at)
    VALUES($1,$2,$3,$4,$5,$6,'connected',now(),now()) RETURNING id`, [accountId, userId, phoneNumberId, next('77'), encrypt('test-only-token'), encrypt('test-only-verify')]);
  return { id: row.id, phoneNumberId };
}
const wa = (to: Line, from: string, message: Record<string, unknown>) => processWebhook({ entry: [{ id: '123', changes: [{ field: 'messages', value: {
  messaging_product: 'whatsapp', metadata: { phone_number_id: to.phoneNumberId, display_phone_number: '15550001111' },
  contacts: [{ wa_id: from, profile: { name: 'Edit test' } }], messages: [{ from, id: next('wamid.'), timestamp: ago(60), ...message }] } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
async function written(to: Line, from: string, body: string, seconds = 60, id = next('wamid.w')) {
  await wa(to, from, { id, type: 'text', text: { body }, timestamp: ago(seconds) });
  return id;
}
const waEdit = (to: Line, from: string, original: unknown, body: string, seconds = 30, message: Record<string, unknown> = { type: 'text', text: { body } }) =>
  wa(to, from, { type: 'edit', timestamp: ago(seconds), edit: { original_message_id: original, message } });
async function ig(account: string, from: string, event: Record<string, unknown>, at = Date.now() - 60_000) {
  const body = { object: 'instagram', entry: [{ id: account, time: Date.now() + (++n), messaging: [{ sender: { id: from }, recipient: { id: account }, timestamp: at, ...event }] }] };
  await processInstagramWebhookJob({ receiptId: await persistInstagramWebhook(JSON.stringify(body), body) });
}
const igEdit = (account: string, from: string, mid: string, text: string, number: number | string = 1, at?: number) =>
  ig(account, from, { message_edit: { mid, text, num_edit: number } }, at);

const row = (providerId: string) => one('SELECT * FROM messages WHERE message_id=$1', [providerId]);
const chatOf = async (providerId: string) => one('SELECT c.* FROM conversations c JOIN messages m ON m.conversation_id=c.id WHERE m.message_id=$1', [providerId]);
const contactOf = async (providerId: string) => one('SELECT ct.* FROM contacts ct JOIN conversations c ON c.contact_id=ct.id JOIN messages m ON m.conversation_id=c.id WHERE m.message_id=$1', [providerId]);
const retries = () => q('SELECT id, payload, dedupe_key FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type=$2 ORDER BY created_at', [[A, B], MESSAGE_EDIT_RETRY_JOB]);
/** The job of the message's arrival, and its run by the real worker code. */
const arrival = async (providerId: string) => one("SELECT id, status, payload FROM jobs WHERE dedupe_key='inbound:' || $1", [(await row(providerId)).id]);
const runArrival = async (providerId: string) => processInboundActions((await arrival(providerId)).payload as MessageActionsPayload);
const untouched = async (id: string, text: string) => expect(await row(id)).toMatchObject({ content_text: text, edited_by_customer_at: null });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('messages the customer edited, on PostgreSQL (A04 249)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Edit test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Edit A',$2),($3,'Edit B',$4)", [A, userA, B, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, userA, B, userB]);
    a1 = await line(A, userA); a2 = await line(A, userA); b1 = await line(B, userB);
    for (const [account, user, id] of [[A, userA, igA], [B, userB, igB]])
      await q('INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,$3,$4,$5,$6)',
        [account, id, `shop${id}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], user]);
  });
  beforeEach(async () => {
    for (const [key, value] of Object.entries({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
      APP_URL: 'https://app.example.test', WHATSAPP_MESSAGE_EDIT_ENABLED: 'true', INSTAGRAM_MESSAGE_EDIT_ENABLED: 'true', WHATSAPP_MESSAGE_DELETE_ENABLED: 'true' })) vi.stubEnv(key, value);
    h.hook.mockClear();
    h.stop.mockReset().mockImplementation((record) => record());
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
    await q("DELETE FROM whatsapp_unroutable_webhooks WHERE event='EDIT_NOT_MATCHED'");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it.each(['', 'false', 'TRUE', '1'])('switches %j: as before (an unsupported WhatsApp message, an Instagram event that is only counted)', async (value) => {
    vi.stubEnv('WHATSAPP_MESSAGE_EDIT_ENABLED', value);
    vi.stubEnv('INSTAGRAM_MESSAGE_EDIT_ENABLED', value);
    const from = next('9197'), igsid = next('6'), mid = next('mid-off');
    const id = await written(a1, from, 'first');
    await waEdit(a1, from, id, 'second');
    await untouched(id, 'first');
    expect(await chatOf(id)).toMatchObject({ last_message_text: '[Unsupported message type: edit]', unread_count: 2 });
    await ig(igA, igsid, { message: { mid, text: 'first' } });
    const count = async () => Number((await one('SELECT unsupported_event_count AS c FROM instagram_accounts WHERE ig_user_id=$1', [igA])).c);
    const before = await count();
    await igEdit(igA, igsid, mid, 'second');
    await untouched(mid, 'first');
    expect(await count()).toBe(before + 1);
    expect(await retries()).toEqual([]);
  });

  it('WhatsApp: the new text, the mark and the list line; nothing a new message would cause', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'I want 2 cakes');
    const before = { message: await row(id), chat: await chatOf(id), jobs: (await q('SELECT count(*)::int AS c FROM jobs WHERE tenant_id=$1', [A]))[0].c };
    await waEdit(a1, from, id, 'I want 3 cakes');
    const after = await row(id);
    expect(after).toMatchObject({ content_text: 'I want 3 cakes', created_at: before.message.created_at, arrival_sequence: before.message.arrival_sequence, status: before.message.status });
    expect(after.edited_by_customer_at).toBeInstanceOf(Date);
    const chat = await chatOf(id);
    expect(chat.last_message_text).toBe('I want 3 cakes');
    for (const key of ['unread_count', 'last_message_at', 'status', 'archived_at', 'assigned_agent_id']) expect(chat[key], key).toEqual(before.chat[key]);
    expect((await q('SELECT count(*)::int AS c FROM messages WHERE conversation_id=$1', [chat.id]))[0].c).toBe(1);
    expect((await q('SELECT count(*)::int AS c FROM jobs WHERE tenant_id=$1', [A]))[0].c).toBe(before.jobs);
    expect(h.hook).not.toHaveBeenCalled();
    // Search finds the new words only.
    const search = (text: string) => withTenant({ accountId: A, userId: userA, role: 'owner' }, (tx) => searchInboxMessages(tx, { accountId: A, userId: userA, role: 'owner' }, parseInboxSearchParams(new URLSearchParams({ q: text }), userA)));
    expect(JSON.stringify(await search('3 cakes'))).toContain(after.id);
    expect(JSON.stringify(await search('2 cakes'))).not.toContain(after.id);
  });

  it('what the message still has to start reads the new text, and a finished job forgets the old one', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'old words'), done = await written(a1, from, 'old finished words');
    const job = async (providerId: string) => one("SELECT payload FROM jobs WHERE dedupe_key='inbound:' || $1", [(await row(providerId)).id]);
    await q("UPDATE jobs SET status='done' WHERE dedupe_key='inbound:' || $1", [(await row(done)).id]);
    await waEdit(a1, from, id, 'new "words"');
    await waEdit(a1, from, done, 'new finished words');
    expect((await job(id)).payload).toMatchObject({ contentText: 'new "words"', metaMessageId: id });
    expect((await job(done)).payload.contentText).toBe('new finished words');
  });

  it('only the customer who wrote it, on the number and in the workspace it came to', async () => {
    const from = next('9197'), other = next('9198');
    const id = await written(a1, from, 'mine');
    await written(a1, other, 'hello'); await written(a2, from, 'hello'); await written(b1, from, 'hello');
    await waEdit(a1, other, id, 'wrong person');
    await waEdit(a2, from, id, 'wrong number');
    await waEdit(b1, from, id, 'wrong workspace');
    await untouched(id, 'mine');
    const ours = next('wamid.o');
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,message_id,content_type,content_text) VALUES($1,$2,'agent',$3,'text','from us')", [A, (await chatOf(id)).id, ours]);
    await waEdit(a1, from, ours, 'not yours');
    await untouched(ours, 'from us');
  });

  it('a customer without a phone number is matched by their WhatsApp user id, never by an empty number', async () => {
    const user = `IN.${next('77')}`, stranger = `IN.${next('78')}`, id = next('wamid.u');
    const send = (who: string, message: Record<string, unknown>) => processWebhook({ entry: [{ id: '123', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: a1.phoneNumberId },
      contacts: [{ user_id: who, profile: { name: 'No number' } }], messages: [{ from_user_id: who, id: next('wamid.'), timestamp: ago(60), ...message }] } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
    await send(user, { id, type: 'text', text: { body: 'first' } });
    const change = (body: string) => ({ type: 'edit', edit: { original_message_id: id, message: { type: 'text', text: { body } } } });
    await send(stranger, change('from a stranger'));
    await untouched(id, 'first');
    await send(user, change('second'));
    expect((await row(id)).content_text).toBe('second');
  });

  it('only a newer edit counts, and a repeated notice changes nothing', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'one', 100);
    await waEdit(a1, from, id, 'three', 30);
    const mark = (await row(id)).edited_by_customer_at;
    await waEdit(a1, from, id, 'two', 60);
    expect((await row(id)).content_text).toBe('three');
    await waEdit(a1, from, id, 'three', 30);
    expect(await row(id)).toMatchObject({ content_text: 'three', edited_by_customer_at: mark });
    await waEdit(a1, from, id, 'four', 10);
    expect((await row(id)).content_text).toBe('four');
    expect(await retries()).toEqual([]);
  });

  it('an older message changes, the list line stays', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'same words', 100);
    await written(a1, from, 'same words', 60);
    await waEdit(a1, from, id, 'changed');
    expect((await row(id)).content_text).toBe('changed');
    expect((await chatOf(id)).last_message_text).toBe('same words');
  });

  it('a caption changes and the file stays; without a caption the list says what it is', async () => {
    const from = next('9197');
    const conversation = (await chatOf(await written(a1, from, 'hello', 100))).id;
    const file = async (type: string, caption: string | null) => {
      const id = next('wamid.f');
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,message_id,content_type,content_text,media_url,media_type) VALUES($1,$2,'customer',$3,$4,$5,'/api/whatsapp/media/1','x/y')", [A, conversation, id, type, caption]);
      await q('UPDATE conversations SET last_message_text=$2 WHERE id=$1', [conversation, caption ?? `[${type}]`]);
      return id;
    };
    const photo = await file('image', 'our shp');
    await waEdit(a1, from, photo, '', 30, { type: 'image', image: { id: '99', mime_type: 'image/jpeg', caption: 'our shop' } });
    expect(await row(photo)).toMatchObject({ content_text: 'our shop', media_url: '/api/whatsapp/media/1', media_type: 'x/y', content_type: 'image' });
    await waEdit(a1, from, photo, '', 20, { type: 'image', image: { id: '99', mime_type: 'image/jpeg' } });
    expect((await row(photo)).content_text).toBeNull();
    expect((await chatOf(photo)).last_message_text).toBe('[image]');
    const pdf = await file('document', 'the bill');
    await waEdit(a1, from, pdf, '', 30, { type: 'document', document: { id: '99', filename: 'bill.pdf' } });
    expect((await row(pdf)).content_text).toBe('bill.pdf');
    // Another kind of message than the stored one, or a kind that cannot be edited, changes nothing.
    await waEdit(a1, from, pdf, 'now a text', 10);
    await waEdit(a1, from, pdf, '', 10, { type: 'audio', audio: { id: '1' } });
    await waEdit(a1, from, pdf, '', 10, { type: 'text' });
    expect((await row(pdf)).content_text).toBe('bill.pdf');
    // STOP as a caption is no request to stop, as for a new message.
    await waEdit(a1, from, photo, '', 5, { type: 'image', image: { id: '99', caption: 'STOP' } });
    expect((await row(photo)).content_text).toBe('STOP');
    expect((await contactOf(photo)).opted_out_at).toBeNull();
  });

  it('a very long text, a broken letter at its end and a NUL character are stored safely', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'short');
    await waEdit(a1, from, id, `\u0000${'क '.repeat(40_000)}`, 40);
    expect((await row(id)).content_text).toHaveLength(65_536);
    await waEdit(a1, from, id, `${'a'.repeat(65_535)}😀`, 20);
    expect((await row(id)).content_text).toBe('a'.repeat(65_535));
  });

  it('a deleted message stays deleted, also one whose text the workspace keeps', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'secret', 100);
    await wa(a1, from, { type: 'revoke', timestamp: ago(50), revoke: { original_message_id: id } });
    await waEdit(a1, from, id, 'secret again');
    expect(await row(id)).toMatchObject({ content_text: null, edited_by_customer_at: null });
    expect((await chatOf(id)).last_message_text).toBe(DELETED_PREVIEW);
    await q('INSERT INTO workspace_inbox_settings(account_id,keep_customer_deleted_messages) VALUES($1,true) ON CONFLICT(account_id) DO UPDATE SET keep_customer_deleted_messages=true', [A]);
    try {
      const kept = await written(a1, from, 'kept', 100);
      await wa(a1, from, { type: 'revoke', timestamp: ago(50), revoke: { original_message_id: kept } });
      await waEdit(a1, from, kept, 'changed');
      await untouched(kept, 'kept');
    } finally {
      await q('UPDATE workspace_inbox_settings SET keep_customer_deleted_messages=false WHERE account_id=$1', [A]);
    }
    expect(await retries()).toEqual([]);
  });

  it('a hidden message stays hidden, and its text does not come back to the list', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'hide me');
    await q('UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE message_id=$1', [id, userA]);
    await q('UPDATE conversations SET last_message_text=$2 WHERE id=$1', [(await chatOf(id)).id, HIDDEN_PREVIEW]);
    await waEdit(a1, from, id, 'show me');
    expect((await row(id)).hidden_at).toBeInstanceOf(Date);
    expect((await chatOf(id)).last_message_text).toBe(HIDDEN_PREVIEW);
  });

  it('a chat being cleared, and an erased contact: the text never comes back', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'clear me');
    const chat = await chatOf(id);
    await requestChatDelete({ accountId: A, userId: userA, role: 'owner' }, chat.id, 'clear');
    await waEdit(a1, from, id, 'too late');
    await untouched(id, 'clear me');
    await q('DELETE FROM contacts WHERE id=$1', [chat.contact_id]);
    await waEdit(a1, from, id, 'after the erasure', 5);
    expect(await row(id)).toBeUndefined();
    expect(await q('SELECT 1 FROM contacts WHERE account_id=$1 AND phone_normalized=$2', [A, from])).toEqual([]);
    const [job] = await retries();
    await handleMessageEditRetryJob(A, job.payload, true);
    expect((await retries())[0].payload).not.toHaveProperty('text');
    expect(JSON.stringify(await q('SELECT * FROM whatsapp_unroutable_webhooks WHERE event=$1', ['EDIT_NOT_MATCHED']))).not.toContain('erasure');
  });

  it('edits that come before their message are tried again; the newest one wins and the jobs forget the text', async () => {
    const from = next('9197'), id = next('wamid.late');
    await waEdit(a1, from, id, 'second', 40);
    await waEdit(a1, from, id, 'third', 20);
    await waEdit(a1, from, id, 'third', 20);
    const jobs = await retries();
    expect(jobs).toHaveLength(2);
    await expect(handleMessageEditRetryJob(A, jobs[1].payload, false)).rejects.toThrow('not stored yet');
    await wa(a1, from, { id, type: 'text', text: { body: 'first' }, timestamp: ago(60) });
    await handleMessageEditRetryJob(A, jobs[1].payload, false);
    await handleMessageEditRetryJob(A, jobs[0].payload, false);
    expect((await row(id)).content_text).toBe('third');
    for (const job of await retries()) {
      expect(job.payload).not.toHaveProperty('text');
      await handleMessageEditRetryJob(A, job.payload, false);
    }
    expect((await row(id)).content_text).toBe('third');
  });

  it('a waiting edit is dropped when the switch is turned off, and another workspace cannot run it', async () => {
    const from = next('9197'), id = next('wamid.drop');
    await waEdit(a1, from, id, 'second');
    const [job] = await retries();
    await wa(a1, from, { id, type: 'text', text: { body: 'first' } });
    await handleMessageEditRetryJob(B, job.payload, true);
    await untouched(id, 'first');
    vi.stubEnv('WHATSAPP_MESSAGE_EDIT_ENABLED', '');
    await handleMessageEditRetryJob(A, job.payload, false);
    await untouched(id, 'first');
    expect((await retries())[0].payload).not.toHaveProperty('text');
    await expect(handleMessageEditRetryJob(A, { text: 'x' }, false)).rejects.toThrow('Invalid');
  });

  it('a stop word: the opt-out once, no answer, no AI turn; a repeat never undoes a later START', async () => {
    const from = next('9197');
    const id = await written(a1, from, 'hi');
    const stored = await row(id), chat = await chatOf(id);
    await q("UPDATE jobs SET status='done' WHERE dedupe_key='inbound:' || $1", [stored.id]);
    for (const type of ['ai.auto_reply_burst', 'ai.auto_reply_retry']) await q('INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES($1,$2,$3,$4)', [type, A, JSON.stringify({ messageId: stored.id, conversationId: chat.id }), randomUUID()]);
    await waEdit(a1, from, id, 'Stop.');
    const contact = await contactOf(id);
    expect(contact).toMatchObject({ opt_out_source: 'keyword' });
    expect(contact.opted_out_at).toBeInstanceOf(Date);
    expect((await row(id)).content_text).toBe('Stop.');
    expect(await q("SELECT type FROM jobs WHERE tenant_id=$1 AND status='pending'", [A])).toEqual([]);
    expect(await q("SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_type<>'customer'", [chat.id])).toEqual([]);
    expect(await q('SELECT 1 FROM outbound_intents WHERE account_id=$1', [A])).toEqual([]);
    await q('UPDATE contacts SET opted_out_at=NULL WHERE id=$1', [contact.id]);
    await waEdit(a1, from, id, 'Stop.');
    expect((await contactOf(id)).opted_out_at).toBeNull();
    // An edit never opts anybody in.
    await waEdit(a1, from, id, 'STOP', 20);
    await waEdit(a1, from, id, 'START', 10);
    expect((await contactOf(id)).opted_out_at).toBeInstanceOf(Date);
  });

  /** One customer on each channel: a message, edits of it (a higher number is a newer edit), the opt-out there and how the team lifts it. */
  const channels = [
    ['WhatsApp', () => { const from = next('9197'); return { write: (text: string, seconds = 60, id?: string) => written(a1, from, text, seconds, id), edit: (id: string, text: string, number: number) => waEdit(a1, from, id, text, 40 - number), column: 'opted_out_at',
      lift: (contactId: string) => setWhatsAppConsent({ accountId: A, userId: userA, role: 'owner' }, contactId, 'cleared') }; }],
    ['Instagram', () => { const igsid = next('6'); return { write: async (text: string, seconds = 60, mid = next('mid-c')) => { await ig(igA, igsid, { message: { mid, text } }, Number(ago(seconds)) * 1000); return mid; },
      edit: (id: string, text: string, number: number) => igEdit(igA, igsid, id, text, number, Number(ago(40 - number)) * 1000), column: 'instagram_opted_out_at',
      lift: (contactId: string) => setInstagramConsentByMember({ accountId: A, userId: userA, role: 'owner' }, contactId, 'opted_in') }; }],
  ] as const;
  const out = async (id: string, column: string) => (await contactOf(id))[column] !== null;
  const settle = async (id: string, status: string) => q('UPDATE jobs SET status=$2 WHERE id=$1', [(await arrival(id)).id, status]);
  /** The arrival job as the worker runs it: with the text it claimed. */
  const finish = async (id: string, payload?: MessageActionsPayload) => { await processInboundActions(payload ?? (await arrival(id)).payload as MessageActionsPayload); await settle(id, 'done'); };
  const retry = async (index = 0, last = false) => handleMessageEditRetryJob(A, (await retries())[index].payload, last);
  describe.each(channels)('%s: the first message is still waiting to be processed', (_name, customer) => {
    it.each([[['Stop please']], [['Call me', 'Tomorrow']], [['START']], [['START', 'Tomorrow']]])('STOP edited to %j still opts out', async (texts) => {
      const c = customer(), id = await c.write('STOP');
      for (const [i, text] of texts.entries()) await c.edit(id, text, i + 1);
      expect((await row(id)).content_text).toBe(texts.at(-1));
      expect((await arrival(id)).payload.contentText).toBe('STOP');
      await runArrival(id);
      expect(await out(id, c.column)).toBe(true);
    });
    it.each([[['START']], [['START', 'Hello again']]])('"hello" edited to %j opts nobody in', async (texts) => {
      const c = customer(), id = await c.write('hello');
      await q(`UPDATE contacts SET ${c.column}=now() WHERE id=$1`, [(await contactOf(id)).id]);
      for (const [i, text] of texts.entries()) await c.edit(id, text, i + 1);
      expect((await arrival(id)).payload.contentText).toBe(texts.length === 1 ? 'hello' : 'Hello again');
      await runArrival(id);
      expect(await out(id, c.column)).toBe(true);
    });
    it('START edited to STOP, and then to something else, opts out', async () => {
      const c = customer(), id = await c.write('START');
      await c.edit(id, 'STOP', 1);
      await c.edit(id, 'Thanks', 2);
      expect((await arrival(id)).payload.contentText).toBe('STOP');
      await runArrival(id);
      expect(await out(id, c.column)).toBe(true);
    });
    it('a finished job keeps no text around a consent word, whatever edits follow', async () => {
      for (const texts of [['STOP', 'Stop please', 'Tomorrow'], ['hello', 'START'], ['hello', 'STOP', 'Tomorrow']]) {
        const c = customer(), id = await c.write(texts[0]);
        await q("UPDATE jobs SET status='done' WHERE id=$1", [(await arrival(id)).id]);
        for (const [i, text] of texts.slice(1).entries()) {
          await c.edit(id, text, i + 1);
          expect((await arrival(id)).payload, text).toMatchObject({ contentText: null });
        }
      }
    });
    it('a failed job is not finished: its STOP stays, or a new one goes in, for the copy Needs review runs', async () => {
      for (const texts of [['STOP', 'Stop please', 'Tomorrow'], ['hello', 'STOP', 'Tomorrow']]) {
        const c = customer(), id = await c.write(texts[0]), job = await arrival(id);
        await settle(id, 'failed');
        for (const [i, text] of texts.slice(1).entries()) await c.edit(id, text, i + 1);
        expect((await arrival(id)).payload).toMatchObject({ contentText: 'STOP' });
        const [intent] = await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,job_id) VALUES($1,$2,'unknown',$3) RETURNING id", [A, `${A}:consent:${(await row(id)).id}:opt_out`, job.id]);
        expect(await resolveNeedsReview({ accountId: A, userId: userA, role: 'owner' }, intent.id, 'send_again')).toMatchObject({ requeued: true });
        const copy = await one('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${intent.id}`]);
        await processInboundActions(copy.payload);
        expect(await out(id, c.column)).toBe(true);
        await q('DELETE FROM outbound_intents WHERE id=$1', [intent.id]);
      }
    });
  });

  describe.each(channels)('%s: a STOP is never lost', (_name, customer) => {
    it('START edited to STOP before it is stored: the START that arrives and runs in between does not win', async () => {
      const c = customer(), known = await c.write('hello'), id = next('mid-late');
      await c.edit(id, 'STOP', 1);
      expect(await out(known, c.column)).toBe(true);
      expect((await retries())[0].payload).toMatchObject({ stopped: true });
      await c.write('START', 60, id);
      await finish(id);
      expect(await out(id, c.column)).toBe(false);
      await retry();
      expect(await out(id, c.column)).toBe(true);
      expect((await row(id)).content_text).toBe('STOP');
      expect((await arrival(id)).payload.contentText).toBeNull();
    });

    it('the same with a newer edit after the STOP that is tried first', async () => {
      const c = customer(), known = await c.write('hello'), id = next('mid-late');
      await c.edit(id, 'STOP', 1);
      await c.edit(id, 'Thanks', 2);
      await c.write('START', 60, id);
      await finish(id);
      await retry(1);
      await retry(0);
      expect((await row(id)).content_text).toBe('Thanks');
      expect(await out(known, c.column)).toBe(true);
    });

    it('while the START is being processed the edit waits, however often it is tried, and then opts out', async () => {
      const c = customer(), id = await c.write('START'), claimed = (await arrival(id)).payload as MessageActionsPayload;
      await settle(id, 'running');
      await c.edit(id, 'STOP', 1);
      await untouched(id, 'START');
      expect(await out(id, c.column)).toBe(true);
      // Held: it goes back to the queue without spending an attempt, also on its last one.
      for (const last of [false, true]) await expect(retry(0, last)).rejects.toMatchObject({ name: 'JobHeldError' });
      expect((await retries())[0].payload.text).toBe('STOP');
      // The STOP was sent after it (contacts/consent-order.ts).
      await finish(id, claimed);
      expect(await out(id, c.column)).toBe(true);
      await retry();
      expect(await out(id, c.column)).toBe(true);
      expect((await row(id)).content_text).toBe('STOP');
      expect((await retries())[0].payload).not.toHaveProperty('text');
    });

    it('a START processed between the opt-out and the new text, the time of the STOP not kept; after a crash there the repeated notice opts out', async () => {
      for (const crash of [false, true]) {
        const c = customer(), id = await c.write('START');
        h.stop.mockImplementationOnce(async (record) => {
          await record();
          await q("DELETE FROM inbound_action_steps WHERE message_id=$1 AND stage='consent_opt_out'", [(await row(id)).id]);
          await finish(id);
        });
        if (crash) {
          h.stop.mockRejectedValueOnce(new Error('worker died'));
          await expect(c.edit(id, 'STOP', 1)).rejects.toThrow();
          expect(await out(id, c.column)).toBe(false);
        }
        await c.edit(id, 'STOP', 1);
        expect((await row(id)).content_text).toBe('STOP');
        expect(await out(id, c.column)).toBe(true);
      }
    });

    it('a STOP that a newer edit overtook still opts out, also when a START sent before it was processed later', async () => {
      const c = customer(), id = await c.write('hello');
      await c.edit(id, 'Thanks', 2);
      await finish(await c.write('START', 50));
      // Edited into START: no opt-in.
      await c.edit(await c.write('hi', 20), 'START', 35);
      await c.edit(id, 'STOP', 1);
      expect((await row(id)).content_text).toBe('Thanks');
      expect(await out(id, c.column)).toBe(true);
    });

    it('a STOP that a newer edit overtook replaces a START that is still waiting', async () => {
      const c = customer(), id = await c.write('START');
      await c.edit(id, 'Thanks', 2);
      await c.edit(id, 'STOP', 1);
      expect((await row(id)).content_text).toBe('Thanks');
      await finish(id);
      expect(await out(id, c.column)).toBe(true);
    });

    it('but never undoes a START sent after it, or an opt-out the team lifted since', async () => {
      const c = customer(), id = await c.write('hello');
      await c.edit(id, 'Thanks', 2);
      await finish(await c.write('START', 10));
      await c.edit(id, 'STOP', 1);
      expect(await out(id, c.column)).toBe(false);

      const d = customer(), other = await d.write('hello');
      await d.edit(other, 'STOP', 1);
      await d.edit(other, 'Thanks', 2);
      await d.lift((await contactOf(other)).id);
      expect(await out(other, d.column)).toBe(false);
      await d.edit(other, 'STOP', 1);
      expect(await out(other, d.column)).toBe(false);
    });
  });

  it('a first message still waiting, edited into a stop word: the one confirmation of an ordinary STOP', async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    const meta = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', meta);
    await q("INSERT INTO consent_settings(account_id,opt_out_keywords,opt_out_reply) VALUES($1,'{basta}','You are unsubscribed.')", [A]);
    try {
      const from = next('9197'), id = await written(a1, from, 'hello');
      await waEdit(a1, from, id, 'Basta');
      expect((await contactOf(id)).opted_out_at).toBeInstanceOf(Date);
      expect(meta).not.toHaveBeenCalled();
      await runArrival(id);
      await runArrival(id);
      expect(meta).toHaveBeenCalledTimes(1);
      expect(await q("SELECT content_text FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [(await chatOf(id)).id])).toEqual([{ content_text: 'You are unsubscribed.' }]);
      // One whose job has run gets none: the opt-out only.
      const later = next('9197'), done = await written(a1, later, 'hello');
      await runArrival(done);
      await q("UPDATE jobs SET status='done' WHERE id=$1", [(await arrival(done)).id]);
      await waEdit(a1, later, done, 'Basta');
      expect((await contactOf(done)).opted_out_at).toBeInstanceOf(Date);
      expect(meta).toHaveBeenCalledTimes(1);
    } finally {
      await q('DELETE FROM consent_settings WHERE account_id=$1', [A]);
    }
  });

  it('STOP as the caption of a message that is not there opts nobody out; a typed one does', async () => {
    const from = next('9197'), id = await written(a1, from, 'hello');
    await waEdit(a1, from, next('wamid.gone'), '', 30, { type: 'image', image: { id: '99', caption: 'STOP' } });
    expect((await contactOf(id)).opted_out_at).toBeNull();
    for (const job of await retries()) await handleMessageEditRetryJob(A, job.payload, true);
    expect((await contactOf(id)).opted_out_at).toBeNull();
    await waEdit(a1, from, next('wamid.gone'), 'STOP');
    expect((await contactOf(id)).opted_out_at).toBeInstanceOf(Date);
  });

  it.each(['pending', 'running', 'done', 'failed'])('erasing the contact removes its %s edits, and a running one writes nothing back', async (status) => {
    const from = next('9197'), user = `IN.${next('77')}`, igsid = next('6'), other = next('9198');
    const id = await written(a1, from, 'hello'), mid = next('mid-g'), keep = await written(a1, other, 'hello');
    await ig(igA, igsid, { message: { mid, text: 'hello' } });
    const contact = (await contactOf(id)).id;
    // One person on both channels, with a WhatsApp user id.
    await q('UPDATE contacts SET wa_user_id=$2 WHERE id=$1', [contact, user]);
    await q('UPDATE contact_channel_identities SET contact_id=$2 WHERE external_id=$1', [igsid, contact]);
    await waEdit(a1, from, next('wamid.gone'), 'private phone words');
    await processWebhook({ entry: [{ id: '123', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: a1.phoneNumberId }, contacts: [{ user_id: user, profile: { name: 'x' } }],
      messages: [{ from_user_id: user, id: next('wamid.'), timestamp: ago(30), type: 'edit', edit: { original_message_id: next('wamid.gone'), message: { type: 'text', text: { body: 'private user words' } } } }] } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
    await igEdit(igA, igsid, next('mid-gone'), 'private instagram words');
    await waEdit(a1, other, next('wamid.gone'), 'words of somebody else');
    const before = await retries();
    expect(before.filter((job) => JSON.stringify(job.payload).includes('private'))).toHaveLength(3);
    await q('UPDATE jobs SET status=$2 WHERE tenant_id=$1 AND type=$3', [A, status, MESSAGE_EDIT_RETRY_JOB]);
    await runContactErasure(A, { contactId: contact });
    // Neither the words nor who sent them; the other customer's edit stays.
    expect((await retries()).map((job) => job.id)).toEqual(before.filter((job) => job.payload.sender.phone === other).map((job) => job.id));
    // The worker still holds what it read; its runs find neither the message nor the row.
    for (const job of before) if (JSON.stringify(job.payload).includes('private')) await handleMessageEditRetryJob(A, job.payload, true);
    const left = await q("SELECT payload::text AS text FROM jobs WHERE tenant_id=$1", [A]);
    expect(left.filter((job) => job.text.includes('private'))).toEqual([]);
    expect(left.filter((job) => job.text.includes('words of somebody else'))).toHaveLength(1);
    expect(await row(keep)).toBeDefined();
    expect(await row(id)).toBeUndefined();
  });

  it('erasing the contact also finds its waiting edits by the number with a trunk 0, not those of somebody who has that number', async () => {
    const from = next('9197'), local = `910${from.slice(2)}`, second = next('9198'), taken = `910${second.slice(2)}`;
    const contact = (await contactOf(await written(a1, from, 'hello'))).id, contact2 = (await contactOf(await written(a1, second, 'hello'))).id;
    await waEdit(a1, local, next('wamid.gone'), 'words from the local number');
    await waEdit(a1, taken, next('wamid.gone'), 'words of somebody else');
    await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4)', [A, userA, taken, 'Somebody else']);
    await runContactErasure(A, { contactId: contact });
    await runContactErasure(A, { contactId: contact2 });
    expect((await retries()).map((job) => job.payload.text)).toEqual(['words of somebody else']);
  });

  it('locks the chat before the message, as an erasure does', async () => {
    const from = next('9197'), id = await written(a1, from, 'one'), chat = await chatOf(id);
    await q('BEGIN');
    try {
      await q('SELECT 1 FROM conversations WHERE id=$1 FOR UPDATE', [chat.id]);
      const pid = (await one('SELECT pg_backend_pid() AS pid')).pid;
      const edit = waEdit(a1, from, id, 'two');
      await vi.waitFor(async () => expect(await q('SELECT 1 FROM pg_locks l WHERE NOT l.granted AND $1::int = ANY(pg_blocking_pids(l.pid))', [pid])).not.toEqual([]), { timeout: 10_000 });
      expect(await q('SELECT 1 FROM messages WHERE message_id=$1 FOR UPDATE SKIP LOCKED', [id])).toHaveLength(1);
      await q('COMMIT');
      await edit;
    } finally {
      await q('ROLLBACK');
    }
    expect((await row(id)).content_text).toBe('two');
  });

  it('the text leaves the job when its last attempt fails or its worker dies, and not before', async () => {
    const from = next('9197');
    const waiting = async (set: string) => {
      await waEdit(a1, from, next('wamid.gone'), 'waiting words');
      const id = (await retries()).at(-1)!.id;
      return (await q(`UPDATE jobs SET ${set} WHERE id=$1 RETURNING *`, [id]))[0] as Job;
    };
    const now = (job: Job) => one('SELECT status, payload FROM jobs WHERE id=$1', [job.id]);
    const run = "status='running', lease_token=gen_random_uuid(), lease_until=now() + interval '90 seconds'";
    const early = await waiting(`${run}, attempts=1`), last = await waiting(`${run}, attempts=max_attempts`);
    await finishJob(early, new Error('database error'));
    await finishJob(last, new Error('database error'));
    expect(await now(early)).toMatchObject({ status: 'pending', payload: { text: 'waiting words' } });
    expect((await now(last)).status).toBe('failed');
    expect((await now(last)).payload).not.toHaveProperty('text');
    const dead = await waiting("status='running', attempts=max_attempts, lease_until=now() - interval '1 second'");
    await claimJob('timers');
    expect((await now(dead)).status).toBe('failed');
    expect((await now(dead)).payload).not.toHaveProperty('text');
    expect((await now(early)).payload.text).toBe('waiting words');
  });

  it('a stop word counts for whoever sent it, at once and only once, when its message is gone', async () => {
    const from = next('9197'), other = next('9198');
    const mine = await written(a1, from, 'mine'), theirs = await written(a1, other, 'theirs');
    await waEdit(a1, other, mine, 'STOP');
    await untouched(mine, 'mine');
    expect((await contactOf(mine)).opted_out_at).toBeNull();
    expect((await contactOf(theirs)).opted_out_at).toBeInstanceOf(Date);
    await q('UPDATE contacts SET opted_out_at=NULL WHERE id=$1', [(await contactOf(theirs)).id]);
    const at = (await retries())[0].payload.at;
    await wa(a1, other, { type: 'edit', timestamp: String(Date.parse(at) / 1000), edit: { original_message_id: mine, message: { type: 'text', text: { body: 'STOP' } } } });
    await handleMessageEditRetryJob(A, (await retries())[0].payload, true);
    expect((await contactOf(theirs)).opted_out_at).toBeNull();
  });

  it('Instagram: text, mark and list line; the edit number decides when the times are the same', async () => {
    const igsid = next('6'), mid = next('mid-a'), at = Date.now() - 60_000;
    await ig(igA, igsid, { message: { mid, text: 'one' } }, at);
    const unread = (await chatOf(mid)).unread_count;
    await igEdit(igA, igsid, mid, 'three', '2', at);
    await igEdit(igA, igsid, mid, 'two', '1', at + 5_000);
    expect(await row(mid)).toMatchObject({ content_text: 'three' });
    expect(await chatOf(mid)).toMatchObject({ last_message_text: 'three', unread_count: unread });
    await igEdit(igA, igsid, mid, 'four', '3', at);
    await igEdit(igA, igsid, mid, 'four again', '3', at);
    expect((await row(mid)).content_text).toBe('four');
    expect(await retries()).toEqual([]);
  });

  it("Instagram: another person's id, another account, the business's own edit and a tapped button change nothing", async () => {
    const igsid = next('6'), other = next('6'), mid = next('mid-p'), tap = next('mid-t');
    await ig(igA, igsid, { message: { mid, text: 'mine' } });
    await ig(igA, igsid, { message: { mid: tap, text: 'Yes', quick_reply: { payload: 'YES' } } });
    await ig(igA, other, { message: { mid: next('mid-o'), text: 'hello' } });
    await ig(igB, igsid, { message: { mid: next('mid-b'), text: 'hello' } });
    await igEdit(igA, other, mid, 'wrong person');
    await igEdit(igB, igsid, mid, 'wrong account');
    await igEdit(igA, igA, mid, 'the business');
    await igEdit(igA, igsid, tap, 'No');
    await untouched(mid, 'mine');
    await untouched(tap, 'Yes');
  });

  it('Instagram: an edit before its message, a stop word, and a photo whose text changed', async () => {
    const igsid = next('6'), mid = next('mid-e'), photo = next('mid-f');
    await igEdit(igA, igsid, mid, 'stop', 1);
    const [job] = await retries();
    expect(job.payload).not.toHaveProperty('stopped');
    await ig(igA, igsid, { message: { mid, text: 'first' } });
    await handleMessageEditRetryJob(A, job.payload, false);
    expect((await row(mid)).content_text).toBe('stop');
    const contact = await contactOf(mid);
    expect(contact.instagram_opted_out_at).toBeInstanceOf(Date);
    expect(contact.opted_out_at).toBeNull();
    await ig(igA, igsid, { message: { mid: photo, text: 'the blue one', attachments: [{ type: 'image', payload: { url: 'https://cdn.example.test/a.jpg' } }] } });
    await igEdit(igA, igsid, photo, 'the red one');
    expect(await row(photo)).toMatchObject({ content_text: 'the red one', media_url: 'https://cdn.example.test/a.jpg' });
  });

  it('two edits at the same moment: the newer text stays', async () => {
    const from = next('9197');
    for (let round = 0; round < 5; round++) {
      const id = await written(a1, from, 'one', 100);
      await Promise.all([waEdit(a1, from, id, 'two', 60), waEdit(a1, from, id, 'three', 30)]);
      expect((await row(id)).content_text).toBe('three');
    }
  });

  it('a repeated delivery of the first message does not bring its old text back', async () => {
    const from = next('9197'), id = await written(a1, from, 'old');
    await waEdit(a1, from, id, 'new');
    const chat = await chatOf(id);
    await ingestInboundMessage({ accountId: A, userId: userA, contactId: chat.contact_id, conversationId: chat.id, metaMessageId: id, contentType: 'text', contentText: 'old', mediaUrl: null, mediaType: null,
      interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false, whatsappConfigId: a1.id });
    expect((await row(id)).content_text).toBe('new');
    expect((await chatOf(id)).last_message_text).toBe('new');
  });

  it('no browser can write the mark or the text, and another workspace reaches neither', async () => {
    const from = next('9197'), id = await written(a1, from, 'mine');
    const { validateWrite, getResource } = await import('@/lib/data/contracts');
    const tenant = { accountId: A, userId: userA, role: 'owner' as const };
    expect(getResource('messages', true).read).toContain('edited_by_customer_at');
    for (const browser of [true, false]) expect(() => validateWrite('messages', { edited_by_customer_at: new Date().toISOString() }, tenant, browser, 'update')).toThrow();
    // The text: a browser can write it in no way, so neither can an API call that names it beside a column members may change.
    for (const operation of ['insert', 'update', 'upsert']) for (const values of [{ content_text: 'not theirs' }, { status: 'read', content_text: 'not theirs' }])
      expect(() => validateWrite('messages', values, tenant, true, operation), operation).toThrow();
    // Row security: another workspace sees and changes nothing.
    expect(await withTenant({ accountId: B, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE messages SET content_text='x', edited_by_customer_at=now() WHERE message_id=${id}`, getWorkerPrisma())).toBe(0);
  });
});
