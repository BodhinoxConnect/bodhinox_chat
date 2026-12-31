// A01 225 on PostgreSQL: Clear messages and Delete chat, from the accepted request to the finished job. Other workspaces
// and agents are refused; a crash in the middle is finished by the next try; messages that arrive meanwhile stay; what must
// stay stays; shared files stay; no copy of the text is left; the audit rows have no text. File storage is a stand-in.
// Runs against the disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ removed: [] as string[], failOn: null as string | null, failExports: false }));
vi.mock('./chat-export-storage', async (original) => {
  const real = await original<typeof import('./chat-export-storage')>();
  return { ...real, removeChatExportsOfDeletedChats: (...args: Parameters<typeof real.removeChatExportsOfDeletedChats>) => {
    if (h.failExports) throw new Error('database down');
    return real.removeChatExportsOfDeletedChats(...args);
  } };
});
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  storageConfigured: () => true,
  deletePrivateObjects: async () => undefined,
  removeMedia: async (_scope: unknown, _bucket: string, key: string) => {
    if (h.failOn && key.includes(h.failOn)) throw new Error('storage down');
    h.removed.push(key);
  },
}));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { ForbiddenError } from '@/lib/auth/errors';
import { mediaObjectUrl } from '@/lib/storage/client';
import { outboundMessagesCommitted } from '@/lib/billing/limits';
import { monthlyActiveContacts, outboundMessagesThisMonth, resetOutboundCacheForTests } from '@/lib/billing/usage';
import { mergeContacts, previewMerge } from '@/lib/contacts/merge';
import { handleJob } from '@/lib/jobs/handlers';
import { runLockKey } from '@/lib/jobs/lanes';
import { listNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { ingestInboundMessageTx } from '@/lib/whatsapp/ingest';
import { CHAT_DELETE_JOB, requestChatDelete, runChatDelete } from './chat-delete-job';
import { summaryNoteId } from './resolve-summary';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const users = [adminA, agentA, ownerB];
const asAdmin = { accountId: A, userId: adminA, role: 'admin' } satisfies TenantContext;
const asAgent = { accountId: A, userId: agentA, role: 'agent' } satisfies TenantContext;
const asOwnerB = { accountId: B, userId: ownerB, role: 'owner' } satisfies TenantContext;
const seed = String(Date.now()).slice(-8);
/** In every text the customer or the team wrote: must be nowhere once the job is done. */
let SECRET = '';
let owner: pg.Client;
let serial = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);
const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];
const count = async (sql: string, params: unknown[] = []) => Number((await one(`SELECT count(*) AS n FROM ${sql}`, params)).n);

async function chat(channel = 'whatsapp') {
  const contactId = (await one('INSERT INTO contacts(account_id,user_id,phone,name,first_message_text) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [A, adminA, `9198${seed}${String(++serial).padStart(2, '0')}`, 'Erase test', SECRET])).id as string;
  const instagram = channel === 'instagram' ? (await one(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id)
    VALUES($1,$2,'erase','synthetic',$3) RETURNING id`, [A, `${seed}${++serial}`, adminA])).id : null;
  const id = (await one(`INSERT INTO conversations(account_id,user_id,contact_id,status,channel,last_message_text,last_message_at,unread_count,ai_handoff_summary,instagram_account_id)
    VALUES($1,$2,$3,'open',$4,$5,now(),2,$5,$6) RETURNING id`, [A, adminA, contactId, channel, SECRET, instagram])).id as string;
  return { id, contactId };
}
async function message(conversationId: string, over: Record<string, unknown> = {}) {
  return (await one(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id,media_url,interactive_payload,created_at)
    VALUES($1,$2,$3,'text',$4,$5,$6,$7,$8,now() - $9 * interval '1 minute') RETURNING id,message_id`,
    [A, conversationId, over.sender ?? 'customer', SECRET, over.status ?? 'delivered', `wamid.${seed}.${++serial}`, over.media ?? null,
      over.payload ? JSON.stringify(over.payload) : null, over.minutesAgo ?? 60])) as { id: string; message_id: string };
}
const arrive = (c: { id: string; contactId: string }, text: string, isNew = false) => withTenant({ accountId: A, role: 'owner' }, (tx) => ingestInboundMessageTx(tx, {
  accountId: A, userId: adminA, contactId: c.contactId, conversationId: c.id, metaMessageId: `wamid.${seed}.${++serial}`, contentType: 'text',
  contentText: text, mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(),
  wasContactCreated: isNew, wasConversationCreated: isNew,
}), getWorkerPrisma());
const jobsOf = async (conversationId: string) => (await q(`SELECT id, payload, dedupe_key, run_at > now() AS later FROM jobs
  WHERE tenant_id=$1 AND type=$2 AND payload->>'conversationId'=$3 AND status='pending' ORDER BY created_at, id`, [A, CHAT_DELETE_JOB, conversationId])).rows;
/** Runs the queued job, and the ones it queues to go on, as the worker would once they are due. The late look is not one of them. */
async function work(conversationId: string) {
  let result = null;
  for (let i = 0; i < 5; i++) {
    const [job] = (await jobsOf(conversationId)).filter((row) => row.payload.step !== 'tidy');
    if (!job) break;
    result = await runChatDelete(A, job.payload, job.id);
    await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
  }
  return result;
}
/** Runs the look for late copies that a finished job leaves in the queue. */
async function tidy(conversationId: string) {
  const [job] = (await jobsOf(conversationId)).filter((row) => row.payload.step === 'tidy');
  expect(job?.later).toBe(true);
  const result = await runChatDelete(A, job.payload, job.id);
  await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
  return result;
}
const file = async (name: string, inLibrary = false) => {
  const key = `account-${A}/${name}`;
  await q(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,uploaded_by,in_library) VALUES($1,'chat-media',$2,'image/png',1,$3,$4)`, [A, key, adminA, inLibrary]);
  return { key, url: mediaObjectUrl('chat-media', key) };
};
/** Tables of the workspace that still hold the text anywhere, read as the database owner. */
async function whereIsSecret(): Promise<string[]> {
  const tables = (await q(`SELECT DISTINCT table_name AS t, column_name AS c FROM information_schema.columns
    WHERE table_schema='public' AND column_name IN ('account_id','tenant_id') AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname='public')`)).rows;
  const found: string[] = [];
  for (const { t, c } of tables) {
    if (await count(`"${t}" x WHERE x."${c}"=$1 AND strpos(to_jsonb(x)::text,$2)>0`, [A, SECRET])) found.push(t);
  }
  return found.sort();
}

describe('clear messages and delete chat (A01 225)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    vi.stubEnv('ENCRYPTION_KEY', process.env.ENCRYPTION_KEY || 'a'.repeat(64));
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Erase test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Erase A',$2),($3,'Erase B',$4)", [A, adminA, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')`, [A, adminA, agentA, B, ownerB]);
  });
  beforeEach(() => { h.removed = []; h.failOn = null; h.failExports = false; SECRET = `zq${seed}secret${++serial}x`; });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('refuses another workspace and an agent, and changes nothing', async () => {
    const c = await chat();
    await message(c.id);
    expect(await requestChatDelete(asOwnerB, c.id, 'delete')).toBe(false);
    await expect(requestChatDelete(asAgent, c.id, 'clear')).rejects.toBeInstanceOf(ForbiddenError);
    expect(await jobsOf(c.id)).toEqual([]);
    // A job that names another workspace's chat finds nothing either.
    expect(await runChatDelete(B, { conversationId: c.id, action: 'delete', cutoff: '9999999999', requestedAt: '2026-12-26 10:00:00+00' }, randomUUID())).toBe('gone');
    expect(await count('messages WHERE conversation_id=$1', [c.id])).toBe(1);
    expect(await count('audit_logs WHERE resource_id=$1', [c.id])).toBe(0);
  });

  for (const action of ['clear', 'delete'] as const) {
    it(`${action}: removes the messages and every copy, keeps the records, stops what runs`, async () => {
      const c = await chat();
      const photo = await file(`inbound/${action}.png`);
      const m = await message(c.id, { media: photo.url });
      const reply = await message(c.id, { sender: 'agent' });
      await q('INSERT INTO message_reactions(account_id,conversation_id,message_id,actor_type,emoji) VALUES($1,$2,$3,$4,$5)', [A, c.id, m.id, 'customer', '+']);
      await q("INSERT INTO message_transcripts(account_id,message_id,status,text) VALUES($1,$2,'ready',$3)", [A, m.id, SECRET]);
      // Copies.
      await q("INSERT INTO ai_reply_events(account_id,conversation_id,contact_id,inbound_message_id,outcome,reason,customer_text,reply_text) VALUES($1,$2,$3,$4,'replied','answered',$5,$5)",
        [A, c.id, c.contactId, m.message_id, SECRET]);
      await q("INSERT INTO ai_unanswered_questions(account_id,conversation_id,contact_id,question,normalized_question) VALUES($1,$2,$3,$4,$5)", [A, c.id, c.contactId, SECRET, `${SECRET} ${action}`]);
      await q("INSERT INTO ai_suggestions(account_id,conversation_id,kind,prompt_version,created_by,output) VALUES($1,$2,'reply','v1',$3,$4)", [A, c.id, adminA, JSON.stringify({ text: SECRET })]);
      await q("INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at,status) VALUES($1,$2,'whatsapp',$3,$4,now() + interval '1 hour','cancelled')", [A, c.id, adminA, SECRET]);
      await q("INSERT INTO notifications(account_id,user_id,type,conversation_id,contact_id,title,body) VALUES($1,$2,'automation_notice',$3,$4,'Notice',$5)", [A, adminA, c.id, c.contactId, SECRET]);
      await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status) VALUES('inbound.actions',$1,$2,$3,'done')",
        [A, JSON.stringify({ kind: 'message', conversationId: c.id, messageId: m.id, contentText: SECRET }), `inbound:${m.id}`]);
      const hook = JSON.stringify({ event: 'message.received', data: { conversation_id: c.id, whatsapp_message_id: m.message_id, text: SECRET } });
      await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES('webhook.delivery',$1,$2,$3)", [A, JSON.stringify({ endpointId: randomUUID(), event: 'message.received', payload: hook }), `hook:${m.id}`]);
      const endpoint = (await one("INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events) VALUES($1,$2,'https://example.invalid/h','test-only','{message.received}') RETURNING id", [A, adminA])).id;
      await q("INSERT INTO webhook_failed_payloads(account_id,endpoint_id,delivery_id,event,payload_encrypted) VALUES($1,$2,$3,'message.received',$4),($1,$2,$5,'message.received',$6)",
        [A, endpoint, randomUUID(), encrypt(hook), randomUUID(), encrypt(hook.replace(c.id, randomUUID()))]);
      // Running: a chatbot flow and a waiting automation.
      const flow = (await one("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'F','manual') RETURNING id", [A, adminA])).id;
      const run = (await one("INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,vars,last_prompt_message_id) VALUES($1,$2,$3,$4,$5,'active',$6,$7) RETURNING id",
        [A, flow, adminA, c.contactId, c.id, JSON.stringify({ answer: SECRET }), reply.id])).id;
      await q("INSERT INTO outbound_intents(account_id,conversation_id,idempotency_key,status,result) VALUES($1,$2,$3,'accepted',$4)",
        [A, c.id, `${A}:flow:${run}:ask:0:0`, JSON.stringify({ text: SECRET, whatsapp_message_id: 'w' })]);
      const automation = (await one("INSERT INTO automations(account_id,user_id,name,trigger_type) VALUES($1,$2,'Wait','keyword_match') RETURNING id", [A, adminA])).id;
      const log = (await one("INSERT INTO automation_logs(account_id,automation_id,user_id,contact_id,trigger_event,status) VALUES($1,$2,$3,$4,'keyword_match','success') RETURNING id", [A, automation, adminA, c.contactId])).id;
      await q("INSERT INTO automation_pending_executions(account_id,automation_id,user_id,contact_id,log_id,next_step_position,context,status,run_at) VALUES($1,$2,$3,$4,$5,1,$6,'pending',now() + interval '1 day')",
        [A, automation, adminA, c.contactId, log, JSON.stringify({ conversation_id: c.id, message_text: SECRET })]);
      // Records that stay and only lose the link.
      const order = (await one("INSERT INTO orders(account_id,contact_id,conversation_id,source,currency,subtotal_minor,message_id) VALUES($1,$2,$3,'whatsapp','INR',100,$4) RETURNING id", [A, c.contactId, c.id, m.message_id])).id;
      const task = (await one("INSERT INTO tasks(account_id,contact_id,conversation_id,message_id,about_chat,kind,title,created_by) VALUES($1,$2,$3,$4,true,'manual','Call back',$5) RETURNING id", [A, c.contactId, c.id, m.id, adminA])).id;
      const ticket = (await one("INSERT INTO tickets(account_id,contact_id,conversation_id,message_id,number,subject,created_by) VALUES($1,$2,$3,$4,$5,'Refund',$6) RETURNING id", [A, c.contactId, c.id, m.id, 1000 + serial, adminA])).id;
      const link = (await one("INSERT INTO payment_links(account_id,contact_id,conversation_id,provider,reference_id,amount_minor,currency,status) VALUES($1,$2,$3,'razorpay',$4,100,'INR','paid') RETURNING id",
        [A, c.contactId, c.id, randomUUID().replace(/-/g, '')])).id;
      const pipeline = (await one("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'P') RETURNING id", [A, adminA])).id;
      const stage = (await one("INSERT INTO pipeline_stages(account_id,pipeline_id,name) VALUES($1,$2,'S') RETURNING id", [A, pipeline])).id;
      const deal = (await one("INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,conversation_id,title) VALUES($1,$2,$3,$4,$5,$6,'D') RETURNING id", [A, adminA, pipeline, stage, c.contactId, c.id])).id;
      await q("INSERT INTO conversation_notes(account_id,conversation_id,author_id,body,mentions) VALUES($1,$2,$3,'A staff note','{}')", [A, c.id, adminA]);
      // An unclear send of this chat stays on Needs review.
      const unclear = (await one("INSERT INTO outbound_intents(account_id,conversation_id,idempotency_key,status) VALUES($1,$2,$3,'unknown') RETURNING id", [A, c.id, `${A}:ig_send:${reply.id}`])).id;
      expect(await whereIsSecret()).toContain('outbox_events');

      expect(await requestChatDelete(asAdmin, c.id, action)).toBe(true);
      // Stopped at once, before the worker runs.
      expect(await one('SELECT status, end_reason FROM flow_runs WHERE id=$1', [run])).toEqual({ status: 'cancelled', end_reason: action === 'clear' ? 'chat_cleared' : 'chat_deleted' });
      expect((await one('SELECT status FROM automation_pending_executions WHERE log_id=$1', [log])).status).toBe('expired');
      expect(await work(c.id)).toBe(action === 'clear' ? 'cleared' : 'deleted');

      expect(await whereIsSecret()).toEqual([]);
      expect(h.removed).toEqual([photo.key]);
      expect(await count('messages WHERE conversation_id=$1', [c.id])).toBe(0);
      expect(await count('conversations WHERE id=$1', [c.id])).toBe(action === 'clear' ? 1 : 0);
      expect(await count('conversation_notes WHERE conversation_id=$1', [c.id])).toBe(action === 'clear' ? 1 : 0);
      expect(await count('contacts WHERE id=$1', [c.contactId])).toBe(1);
      const kept = action === 'clear' ? c.id : null;
      for (const [table, id] of [['orders', order], ['tasks', task], ['tickets', ticket], ['payment_links', link], ['deals', deal]])
        expect(await one(`SELECT conversation_id, contact_id FROM ${table} WHERE id=$1`, [id]), table).toEqual({ conversation_id: kept, contact_id: c.contactId });
      for (const [table, id] of [['tasks', task], ['tickets', ticket]]) expect((await one(`SELECT message_id FROM ${table} WHERE id=$1`, [id])).message_id).toBeNull();
      expect(await one('SELECT status FROM outbound_intents WHERE id=$1', [unclear])).toEqual({ status: 'unknown' });
      expect(await count('webhook_failed_payloads WHERE endpoint_id=$1', [endpoint])).toBe(1);
      await q('DELETE FROM webhook_failed_payloads WHERE endpoint_id=$1', [endpoint]);
      if (action === 'clear') expect(await one('SELECT last_message_text, unread_count, ai_handoff_summary, status FROM conversations WHERE id=$1', [c.id]))
        .toEqual({ last_message_text: null, unread_count: 0, ai_handoff_summary: null, status: 'open' });
      // The open inboxes hear about it once, without content.
      const events = (await q("SELECT event_type, payload FROM outbox_events WHERE account_id=$1 AND (payload->'old'->>'id'=$2 OR payload->'new'->>'id'=$2 OR payload->'old'->>'conversation_id'=$2) AND split_part(event_type,'.',1) IN ('messages','conversations') ORDER BY event_type", [A, c.id])).rows;
      expect(events.map((e) => e.event_type)).toEqual(action === 'clear' ? ['conversations.UPDATE', 'messages.DELETE'] : ['conversations.DELETE']);
      // Who, when and which action; never the text.
      const audit = (await q('SELECT action, user_id, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 ORDER BY created_at', [A, c.id])).rows;
      expect(audit.map((row) => [row.action, row.user_id])).toEqual([[`inbox.chat_${action}_requested`, adminA], [action === 'clear' ? 'inbox.chat_cleared' : 'inbox.chat_deleted', adminA]]);
      expect(audit.map((row) => Object.keys(row.metadata))).toEqual([[], ['requested_at']]);
    });
  }

  it('goes on after a crash in the middle, and a repeated job changes nothing more', async () => {
    const c = await chat();
    const first = await file('inbound/crash-1.png'), second = await file('inbound/crash-2.png');
    await message(c.id, { media: first.url, minutesAgo: 90 });
    await message(c.id, { media: second.url, minutesAgo: 80 });
    await requestChatDelete(asAdmin, c.id, 'delete');
    const [job] = await jobsOf(c.id);
    h.failOn = 'crash-2';
    await expect(runChatDelete(A, job.payload, job.id)).rejects.toThrow('storage down');
    // Nothing is forgotten: the messages stay until their files are gone.
    expect(await count('messages WHERE conversation_id=$1', [c.id])).toBe(2);
    h.failOn = null;
    expect(await runChatDelete(A, job.payload, job.id)).toBe('deleted');
    expect(h.removed).toEqual([first.key, first.key, second.key]);
    expect(await runChatDelete(A, job.payload, job.id)).toBe('gone');
    expect(await tidy(c.id)).toBe('gone');
    expect(await count("audit_logs WHERE resource_id=$1 AND action='inbox.chat_deleted'", [c.id])).toBe(1);
  });

  it('cuts a long pass and goes on in a new job, queued once', async () => {
    const c = await chat();
    await message(c.id);
    await requestChatDelete(asAdmin, c.id, 'clear');
    const [job] = await jobsOf(c.id);
    expect(await runChatDelete(A, job.payload, job.id, () => {}, { budgetMs: 0 })).toBe('continued');
    expect(await runChatDelete(A, job.payload, job.id, () => {}, { budgetMs: 0 })).toBe('continued');
    const queued = await jobsOf(c.id);
    expect(queued.map((row) => row.payload)).toEqual([job.payload, { ...job.payload, step: 'more' }]);
    expect(await work(c.id)).toBe('cleared');
    // The second job repeated the whole clear: still one finished row.
    expect(await count("audit_logs WHERE resource_id=$1 AND action='inbox.chat_cleared'", [c.id])).toBe(1);
  });

  it('keeps a message that arrives meanwhile; a deleted chat with one stays as the new chat', async () => {
    for (const action of ['clear', 'delete'] as const) {
      const c = await chat();
      await message(c.id);
      await q("INSERT INTO conversation_notes(account_id,conversation_id,author_id,body,mentions) VALUES($1,$2,$3,'Old note','{}')", [A, c.id, adminA]);
      await requestChatDelete(asAdmin, c.id, action);
      const kept = await arrive(c, 'Hello again');
      expect(await work(c.id)).toBe(action === 'clear' ? 'cleared' : 'kept_new_messages');
      expect((await q('SELECT id, content_text FROM messages WHERE conversation_id=$1', [c.id])).rows).toEqual([{ id: kept.messageId, content_text: 'Hello again' }]);
      expect(await one('SELECT last_message_text, unread_count FROM conversations WHERE id=$1', [c.id])).toEqual({ last_message_text: 'Hello again', unread_count: 1 });
      expect(await count('conversation_notes WHERE conversation_id=$1', [c.id])).toBe(action === 'clear' ? 1 : 0);
      // Its own work is still queued.
      expect(await count("jobs WHERE dedupe_key=$1 AND status='pending'", [`inbound:${kept.messageId}`])).toBe(1);
    }
  });

  it('takes the stars of the removed messages; a clear keeps what members set on the chat, a delete does not', async () => {
    const set = (id: string, user: string, muted: string | null, unread: string | null) => q(`INSERT INTO conversation_member_state(account_id,user_id,conversation_id,muted_at,unread_marked_at)
      VALUES($1,$2,$3,now()+$4::interval,now()+$5::interval) ON CONFLICT (account_id,user_id,conversation_id) DO UPDATE SET muted_at=EXCLUDED.muted_at, unread_marked_at=EXCLUDED.unread_marked_at`, [A, user, id, muted, unread]);
    const star = (user: string, id: string) => q('INSERT INTO message_stars(account_id,user_id,message_id) VALUES($1,$2,$3)', [A, user, id]);
    const other = await chat(), elsewhere = await message(other.id);
    await star(adminA, elsewhere.id);
    await set(other.id, adminA, '0', '0');
    for (const [action, late] of [['clear', false], ['delete', false], ['delete', true]] as const) {
      const c = await chat();
      const gone = await message(c.id);
      for (const user of [adminA, agentA]) { await star(user, gone.id); await set(c.id, user, '-1 minute', '-1 minute'); }
      await requestChatDelete(asAdmin, c.id, action);
      const kept = late ? await arrive(c, 'Hello again') : null;
      if (kept) {
        await star(agentA, kept.messageId!);
        // Marked again after the request: that is about the new chat.
        await set(c.id, agentA, '-1 minute', '1 minute');
      }
      await work(c.id);
      expect((await q('SELECT message_id FROM message_stars WHERE account_id=$1 AND message_id<>$2', [A, elsewhere.id])).rows).toEqual(kept ? [{ message_id: kept.messageId }] : []);
      expect((await q('SELECT muted_at IS NOT NULL AS muted, unread_marked_at IS NOT NULL AS unread FROM conversation_member_state WHERE conversation_id=$1 ORDER BY user_id=$2 DESC', [c.id, adminA])).rows)
        .toEqual(action === 'clear' ? [{ muted: true, unread: true }, { muted: true, unread: true }] : late ? [{ muted: false, unread: false }, { muted: false, unread: true }] : []);
      if (kept) await q('DELETE FROM message_stars WHERE message_id=$1', [kept.messageId]);
    }
    expect(await count('message_stars WHERE message_id=$1', [elsewhere.id])).toBe(1);
    expect(await count('conversation_member_state WHERE conversation_id=$1 AND muted_at IS NOT NULL AND unread_marked_at IS NOT NULL', [other.id])).toBe(1);
  });

  it.each(['clear', 'delete'] as const)('%s: the contact forgets what they first wrote, unless a message that stays says the same (S7c)', async (action) => {
    const first = async (id: string) => (await one('SELECT first_message_text AS t FROM contacts WHERE id=$1', [id])).t;
    const alone = await chat();
    await message(alone.id);
    await requestChatDelete(asAdmin, alone.id, action);
    await work(alone.id);
    expect(await first(alone.contactId)).toBeNull();
    // The first message is in the contact's other chat: it stays with that chat and goes with it.
    const both = await chat(), other = await chat('instagram');
    await message(both.id);
    await message(other.id);
    await q('UPDATE conversations SET contact_id=$1 WHERE id=$2', [both.contactId, other.id]);
    await requestChatDelete(asAdmin, both.id, action);
    await work(both.id);
    expect(await first(both.contactId)).toBe(SECRET);
    await requestChatDelete(asAdmin, other.id, action);
    await work(other.id);
    expect(await first(both.contactId)).toBeNull();
  });

  it.each([['this month', 0], ['an earlier month', 40]])('a website visitor whose chat of %s was deleted does not write a first message again (S7c)', async (_when, days) => {
    const c = await chat();
    await message(c.id, { minutesAgo: days * 1440 });
    await requestChatDelete(asAdmin, c.id, 'delete');
    await work(c.id);
    // Only messages of this month keep the contact among the month's active contacts.
    expect(await one("SELECT messages_removed_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS active FROM contacts WHERE id=$1", [c.contactId])).toEqual({ active: days === 0 });
    const next = (await one("INSERT INTO conversations(account_id,user_id,contact_id,status) VALUES($1,$2,$3,'open') RETURNING id", [A, adminA, c.contactId])).id as string;
    await arrive({ id: next, contactId: c.contactId }, 'Here again', true);
    expect(await one('SELECT first_message_text AS t FROM contacts WHERE id=$1', [c.contactId])).toEqual({ t: null });
  });

  it('after a delete the contact can have a new chat', async () => {
    const c = await chat();
    await message(c.id);
    await requestChatDelete(asAdmin, c.id, 'delete');
    expect(await work(c.id)).toBe('deleted');
    // The delivery that still named the old chat is refused, so the webhook's retry looks the chat up again.
    await expect(arrive(c, 'Hi')).rejects.toThrow();
    const id = (await one("INSERT INTO conversations(account_id,user_id,contact_id,status) VALUES($1,$2,$3,'open') RETURNING id", [A, adminA, c.contactId])).id;
    expect((await arrive({ id, contactId: c.contactId }, 'Hi')).inserted).toBe(true);
  });

  it('keeps a file that another message, the library or a template still uses', async () => {
    const c = await chat(), other = await chat();
    const shared = await file('library-copy/shared.png'), card = await file('card.png'), library = await file('library/logo.png', true),
      template = await file('header.png'), alone = await file('alone.png'), inCard = await file('in-card.png'), api = await file('api/price-list.png');
    // Uploaded through the public API: the workspace sends it by its id until it deletes it there.
    await q("UPDATE media_objects SET original_name='price-list.png' WHERE account_id=$1 AND object_key=$2", [A, api.key]);
    for (const f of [shared, card, library, template, alone, api]) await message(c.id, { sender: 'agent', media: f.url });
    await message(c.id, { sender: 'agent', payload: { header: { image: { link: inCard.url } } } });
    // The same file twice in this chat is no reason to keep it.
    await message(c.id, { sender: 'agent', media: alone.url });
    await message(other.id, { sender: 'agent', media: shared.url });
    await message(other.id, { sender: 'agent', payload: { header: { image: { link: card.url } } } });
    await q("INSERT INTO message_templates(account_id,user_id,name,body_text,header_media_url) VALUES($1,$2,$3,'b',$4)", [A, adminA, `t_${seed}`, template.url]);
    await requestChatDelete(asAdmin, c.id, 'clear');
    expect(await work(c.id)).toBe('cleared');
    expect([...h.removed].sort()).toEqual([alone.key, inCard.key].sort());
    // The last user of the shared file is cleared too: now it goes.
    h.removed = [];
    await requestChatDelete(asAdmin, other.id, 'clear');
    await work(other.id);
    expect([...h.removed].sort()).toEqual([card.key, shared.key].sort());
  });

  it('waits for a message that is still going out, then removes one whose outcome stays unclear', async () => {
    const c = await chat();
    const sending = await message(c.id, { sender: 'agent', status: 'sending', minutesAgo: 1 });
    await message(c.id);
    const intent = (await one("INSERT INTO outbound_intents(account_id,conversation_id,idempotency_key,status) VALUES($1,$2,$3,'dispatching') RETURNING id", [A, c.id, `${A}:ig_send:${sending.id}`])).id;
    await requestChatDelete(asAdmin, c.id, 'delete');
    expect(await work(c.id)).toBe('continued');
    expect((await q('SELECT id FROM messages WHERE conversation_id=$1', [c.id])).rows).toEqual([{ id: sending.id }]);
    const [next] = await jobsOf(c.id);
    expect(next.later).toBe(true);
    await q("UPDATE messages SET created_at=now() - interval '11 minutes' WHERE id=$1", [sending.id]);
    expect(await runChatDelete(A, next.payload, next.id)).toBe('deleted');
    // The record of the send stays, so nothing sends it a second time.
    expect(await one('SELECT status, conversation_id FROM outbound_intents WHERE id=$1', [intent])).toEqual({ status: 'dispatching', conversation_id: null });
    await q('DELETE FROM jobs WHERE id=$1', [next.id]);
  });

  it('starts a minute later, in a lane of its own that holds back nothing else of the chat', async () => {
    const c = await chat();
    await message(c.id);
    await requestChatDelete(asAdmin, c.id, 'clear');
    const job = await one(`SELECT type, lane_key, extract(epoch FROM run_at - created_at)::int AS wait FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'conversationId'=$3`, [A, CHAT_DELETE_JOB, c.id]);
    // A WhatsApp send stores its message only after Meta took it: by then it has.
    expect(job).toMatchObject({ lane_key: `chat-delete:${c.id}`, wait: 60 });
    expect(runLockKey(job)).toBeNull();
  });

  it('a contact merge waits for the job, and a request for a running merge', async () => {
    const keep = await chat(), other = await chat();
    // The same number written with a trunk 0: the merge folds one WhatsApp chat into the other.
    await q('UPDATE contacts SET phone=$2 WHERE id=$1', [other.contactId, (await one('SELECT phone FROM contacts WHERE id=$1', [keep.contactId])).phone.replace(/^91/, '910')]);
    await message(keep.id);
    const moved = await message(other.id);
    const busy = { code: 'contact_busy' };
    for (const asked of [keep, other]) {
      await requestChatDelete(asAdmin, asked.id, 'clear');
      await expect(previewMerge(asAdmin, keep.contactId, other.contactId)).rejects.toMatchObject(busy);
      await expect(mergeContacts(asAdmin, keep.contactId, other.contactId)).rejects.toMatchObject(busy);
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type=$2", [A, CHAT_DELETE_JOB]);
    }
    expect(await count('messages WHERE conversation_id=$1', [other.id])).toBe(1);

    // Refused before the merge touches a row: the running job holds the chat's row and wants the contact's.
    const running = new pg.Client({ connectionString: ownerUrl });
    await running.connect();
    try {
      await requestChatDelete(asAdmin, keep.id, 'clear');
      await running.query('BEGIN');
      await running.query('SELECT 1 FROM contacts WHERE id=ANY($1::uuid[]) FOR UPDATE', [[keep.contactId, other.contactId]]);
      const answers = Promise.allSettled([previewMerge(asAdmin, keep.contactId, other.contactId), mergeContacts(asAdmin, keep.contactId, other.contactId)]);
      const first = await Promise.race([answers, new Promise<'waits'>((resolve) => setTimeout(() => resolve('waits'), 5_000))]);
      await running.query('ROLLBACK');
      await answers;
      expect(first).toMatchObject([{ reason: busy }, { reason: busy }]);
    } finally {
      await running.end();
    }
    await q("DELETE FROM jobs WHERE tenant_id=$1 AND type=$2", [A, CHAT_DELETE_JOB]);

    // The merge is under way (held at the contacts' rows, which it locks before the merge function, for the SMS stop) when an admin asks to clear the chat it moves messages into.
    const holder = new pg.Client({ connectionString: ownerUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE', [keep.contactId]);
      const merging = mergeContacts(asAdmin, keep.contactId, other.contactId);
      await expect.poll(() => count("pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FROM contacts%ORDER BY id FOR UPDATE%' AND pid<>pg_backend_pid()"), { timeout: 10_000 }).toBe(1);
      await expect(requestChatDelete(asAdmin, keep.id, 'clear')).rejects.toMatchObject({ code: 'chat_busy', status: 409 });
      await holder.query('COMMIT');
      expect(await merging).toMatchObject({ combinedConversations: 1 });
    } finally {
      await holder.end();
    }
    expect(await jobsOf(keep.id)).toEqual([]);
    expect((await one('SELECT conversation_id FROM messages WHERE id=$1', [moved.id])).conversation_id).toBe(keep.id);
    expect(await requestChatDelete(asAdmin, keep.id, 'clear')).toBe(true);
  });

  it('looks once more for what was written late: a preview, an AI draft, a job', async () => {
    for (const action of ['clear', 'delete'] as const) {
      const c = await chat();
      const m = await message(c.id);
      await requestChatDelete(asAdmin, c.id, action);
      await work(c.id);
      expect(await whereIsSecret()).toEqual([]);
      if (action === 'clear') {
        await q('UPDATE conversations SET last_message_text=$2 WHERE id=$1', [c.id, SECRET]);
        await q("INSERT INTO ai_suggestions(account_id,conversation_id,kind,prompt_version,created_by,output) VALUES($1,$2,'reply','v1',$3,$4)", [A, c.id, adminA, JSON.stringify({ text: SECRET })]);
      }
      await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status) VALUES('inbound.actions',$1,$2,$3,'done')",
        [A, JSON.stringify({ kind: 'message', conversationId: c.id, messageId: m.id, contentText: SECRET }), `inbound:${m.id}`]);
      expect(await whereIsSecret()).not.toEqual([]);
      const chatEvents = "outbox_events WHERE account_id=$1 AND event_type IN ('messages.DELETE','conversations.DELETE') AND COALESCE(payload->'old'->>'conversation_id',payload->'old'->>'id')=$2";
      const before = await count(chatEvents, [A, c.id]);
      expect(await tidy(c.id)).toBe(action === 'clear' ? 'cleared' : 'gone');
      expect(await whereIsSecret()).toEqual([]);
      // An open chat does not load itself again, and nothing is queued or audited twice.
      expect(await count(chatEvents, [A, c.id])).toBe(before);
      expect(await jobsOf(c.id)).toEqual([]);
      expect(await count("audit_logs WHERE resource_id=$1 AND action IN ('inbox.chat_cleared','inbox.chat_deleted')", [c.id])).toBe(1);
    }
  });

  it('leaves everything that belongs to messages after the request, also when the late look runs hours later', async () => {
    const c = await chat();
    await message(c.id);
    await requestChatDelete(asAdmin, c.id, 'clear');
    await q("INSERT INTO ai_unanswered_questions(account_id,conversation_id,question,normalized_question) VALUES($1,$2,$3,$3)", [A, c.id, SECRET]);
    await q("INSERT INTO notifications(account_id,user_id,type,conversation_id,title,body,created_at) VALUES($1,$2,'automation_notice',$3,'Notice',$4,now() - interval '5 seconds')", [A, adminA, c.id, SECRET]);
    await arrive(c, 'Hi  again,\nplease');
    const fresh = (await one("SELECT id FROM messages WHERE conversation_id=$1 AND content_text LIKE 'Hi  again%'", [c.id])).id as string;
    const rows = async () => Object.fromEntries(await Promise.all([
      ['hook', "jobs WHERE tenant_id=$2 AND type='webhook.delivery' AND strpos(payload->>'payload',$1::text)>0"],
      ['reply', 'scheduled_replies WHERE account_id=$2 AND conversation_id=$1::uuid'],
      ['question', 'ai_unanswered_questions WHERE account_id=$2 AND conversation_id=$1::uuid'],
      ['notice', "notifications WHERE account_id=$2 AND conversation_id=$1::uuid AND type='automation_notice'"],
      ['noticeEvent', "outbox_events WHERE account_id=$2 AND event_type='notifications.INSERT' AND payload->'new'->>'conversation_id'=$1::text"],
      ['suggestion', 'ai_suggestions WHERE account_id=$2 AND conversation_id=$1::uuid'],
      ['assessment', 'ai_assessments WHERE account_id=$2 AND conversation_id=$1::uuid'],
      ['note', 'conversation_notes WHERE account_id=$2 AND conversation_id=$1::uuid'],
      ['export', "chat_exports WHERE account_id=$2 AND conversation_id=$1::uuid AND status='queued'"],
      ['log', "report_runs WHERE $1::uuid IS NOT NULL AND account_id=$2 AND kind='message_log' AND expires_at>now()"],
      ['failed', 'webhook_failed_payloads WHERE $1::uuid IS NOT NULL AND account_id=$2'],
      ['handover', 'conversations WHERE id=$1::uuid AND account_id=$2 AND ai_handoff_summary IS NOT NULL'],
    ].map(async ([name, from]) => [name, await count(from, [c.id, A])])));
    // The website chat names its message by the row's id. A question asked before is counted again, with the new words.
    const hook = JSON.stringify({ event: 'message.received', data: { conversation_id: c.id, webchat_message_id: fresh, text: 'Hi again' } });
    await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES('webhook.delivery',$1,$2,$3)", [A, JSON.stringify({ endpointId: randomUUID(), event: 'message.received', payload: hook }), `hook:${fresh}`]);
    await q("INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at,status) VALUES($1,$2,'whatsapp',$3,'New reply',now(),'cancelled')", [A, c.id, adminA]);
    await q("INSERT INTO ai_unanswered_questions(account_id,conversation_id,question,normalized_question,created_at,last_asked_at) VALUES($1,$2,'Hi again',$3,now() - interval '1 day',now() + interval '1 second')", [A, c.id, `new ${seed}`]);
    await q("INSERT INTO notifications(account_id,user_id,type,conversation_id,title,body,created_at) VALUES($1,$2,'automation_notice',$3,'Notice','New notice',now() + interval '1 second')", [A, adminA, c.id]);
    expect(await work(c.id)).toBe('cleared');
    expect(await whereIsSecret()).toEqual([]);
    const kept = { hook: 1, reply: 1, question: 1, notice: 1, noticeEvent: 1 };
    expect(await rows()).toMatchObject(kept);

    // The late look was tried again for hours; meanwhile the chat went on.
    const later = "now() + interval '1 hour'";
    await q(`INSERT INTO ai_suggestions(account_id,conversation_id,kind,prompt_version,created_by,output,created_at) VALUES($1,$2,'reply','v1',$3,'{}',${later})`, [A, c.id, adminA]);
    await q(`INSERT INTO ai_assessments(account_id,contact_id,conversation_id,intent,intent_confidence,qualification,rationale,source_message_ids,source,prompt_version,created_at)
      VALUES($1,$2,$3,'pricing',80,'{}','New',$4,'model','v1',${later})`, [A, c.contactId, c.id, [fresh]]);
    await q(`INSERT INTO conversation_notes(id,account_id,conversation_id,author_id,body,mentions,created_at) VALUES($1,$2,$3,$4,'New summary','{}',${later})`, [summaryNoteId(A, c.id, 0), A, c.id, adminA]);
    await q(`INSERT INTO chat_exports(account_id,conversation_id,requested_by,format,timezone,created_at) VALUES($1,$2,$3,'csv','Asia/Kolkata',${later})`, [A, c.id, adminA]);
    await q(`INSERT INTO report_runs(account_id,kind,requested_by,status,created_at) VALUES($1,'message_log',$2,'running',${later})`, [A, adminA]);
    const endpoint = (await one("INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events) VALUES($1,$2,'https://example.invalid/h','test-only','{message.received}') RETURNING id", [A, adminA])).id;
    await q(`INSERT INTO webhook_failed_payloads(account_id,endpoint_id,delivery_id,event,payload_encrypted,created_at) VALUES($1,$2,$3,'message.received',$4,${later})`, [A, endpoint, randomUUID(), encrypt(hook)]);
    await q(`UPDATE conversations SET ai_handoff_summary='New hand-over', ai_handoff_at=${later} WHERE id=$1`, [c.id]);
    expect(await tidy(c.id)).toBe('cleared');
    expect(await rows()).toEqual({ ...kept, suggestion: 1, assessment: 1, note: 1, export: 1, log: 1, failed: 1, handover: 1 });
    await q('DELETE FROM webhook_failed_payloads WHERE account_id=$1', [A]);
    await q('DELETE FROM report_runs WHERE account_id=$1', [A]);
  });

  it('empties the stored results of the chat’s flow, AI and rule steps, and keeps the records', async () => {
    const flow = (await one("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'F','manual') RETURNING id", [A, adminA])).id;
    const automation = (await one("INSERT INTO automations(account_id,user_id,name,trigger_type) VALUES($1,$2,'Webhook','keyword_match') RETURNING id", [A, adminA])).id;
    const other = await chat();
    /** One finished step of every kind in the chat; returns the rows' keys. */
    const steps = async (c: { id: string; contactId: string }, text: string) => {
      const run = (await one("INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status) VALUES($1,$2,$3,$4,$5,'completed') RETURNING id", [A, flow, adminA, c.contactId, c.id])).id;
      const logs: string[] = [];
      for (let i = 0; i < 2; i++) logs.push((await one("INSERT INTO automation_logs(account_id,automation_id,user_id,contact_id,trigger_event,status) VALUES($1,$2,$3,$4,'keyword_match','success') RETURNING id", [A, automation, adminA, c.contactId])).id);
      // Only a rule that waited names its chat.
      await q("INSERT INTO automation_pending_executions(account_id,automation_id,user_id,contact_id,log_id,next_step_position,context,status,run_at) VALUES($1,$2,$3,$4,$5,1,$6,'done',now())", [A, automation, adminA, c.contactId, logs[0], JSON.stringify({ conversation_id: c.id })]);
      const rows: [string, object][] = [
        [`flow:${run}:ask:0:0`, { text }], [`flow-ai:${run}:wamid.1`, { text, score: 1 }], [`flow-ai:${run}:wamid.1:generation`, { decision: 'answer', text }],
        [`flow-ai-goal:${run}:goal:wamid.1:generation`, { decision: 'answer', text }], [`flow-api:${run}:api:0:0`, { status: 200, mapped: { city: text } }],
        [`ai-goal-extract:${run}:wamid.1`, { values: { name: text }, refused: false }], [`ai-goal-extract:conv:${c.id}:wamid.1`, { values: { company: text }, refused: false }],
        ...logs.map((log): [string, object] => [`auto-webhook:${log}:${randomUUID()}`, { status: 200, mapped: { city: text } }]),
      ];
      for (const [key, result] of rows) await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted',$3)", [A, `${A}:${key}`, JSON.stringify(result)]);
      // Without a result: still going out, or unclear.
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown'),($1,$3,'dispatching')", [A, `${A}:flow-api:${run}:api:1:0`, `${A}:flow-ai:${run}:wamid.2`]);
      return rows.map(([key]) => `${A}:${key}`);
    };
    await steps(other, 'Another chat');
    for (const action of ['clear', 'delete'] as const) {
      const c = await chat();
      await message(c.id);
      const keys = await steps(c, SECRET);
      await requestChatDelete(asAdmin, c.id, action);
      expect(await work(c.id)).toBe(action === 'clear' ? 'cleared' : 'deleted');
      const { rows } = await q('SELECT idempotency_key, status, result FROM outbound_intents WHERE idempotency_key=ANY($1::text[])', [keys]);
      // The keys and the state stay, so nothing is sent or asked twice.
      expect(rows.map((row) => row.idempotency_key).sort()).toEqual([...keys].sort());
      expect(rows.every((row) => row.status === 'accepted')).toBe(true);
      expect(rows.filter((row) => JSON.stringify(row.result).includes(SECRET)).map((row) => row.idempotency_key)).toEqual([]);
      expect(rows.filter((row) => row.result.status === 200)).toHaveLength(3);
    }
    expect(await count("outbound_intents WHERE account_id=$1 AND strpos(result::text,'Another chat')>0", [A])).toBe(9);

    // With a second chat of the contact, a rule that never waited cannot be tied to one of them: its result stays.
    const c = await chat();
    await q('UPDATE conversations SET contact_id=$2 WHERE id=$1', [(await chat('instagram')).id, c.contactId]);
    const keys = await steps(c, SECRET);
    await requestChatDelete(asAdmin, c.id, 'clear');
    await work(c.id);
    expect((await q('SELECT idempotency_key AS k FROM outbound_intents WHERE strpos(result::text,$1)>0', [SECRET])).rows.map((row) => row.k)).toEqual([keys.at(-1)]);
    await q('DELETE FROM outbound_intents WHERE account_id=$1', [A]);
  });

  it('removes a question and a notice about an old message, also when a reply or a new message came before them', async () => {
    const late = async (c: { id: string }) => {
      await q("INSERT INTO ai_unanswered_questions(account_id,conversation_id,question,normalized_question,last_asked_at) VALUES($1,$2,$3,$3,now() + interval '2 seconds')", [A, c.id, SECRET]);
    };
    const answered = await chat();
    await message(answered.id);
    await requestChatDelete(asAdmin, answered.id, 'clear');
    // The bot's answer to the old message is the only one that stays.
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id) VALUES($1,$2,'bot','text','One moment','sent',$3)", [A, answered.id, `wamid.${seed}.${++serial}`]);
    await late(answered);
    await q("INSERT INTO notifications(account_id,user_id,type,conversation_id,title,body,created_at) VALUES($1,$2,'automation_notice',$3,'Notice',$4,now() + interval '2 seconds')", [A, adminA, answered.id, SECRET]);
    expect(await work(answered.id)).toBe('cleared');
    expect(await whereIsSecret()).toEqual([]);
    expect(await count('messages WHERE conversation_id=$1', [answered.id])).toBe(1);

    const goesOn = await chat();
    await message(goesOn.id);
    await requestChatDelete(asAdmin, goesOn.id, 'clear');
    await arrive(goesOn, 'Something new');
    await late(goesOn);
    await q("INSERT INTO ai_unanswered_questions(account_id,conversation_id,question,normalized_question) VALUES($1,$2,'Something new',$3)", [A, goesOn.id, `something ${seed}`]);
    expect(await work(goesOn.id)).toBe('cleared');
    expect((await q('SELECT question FROM ai_unanswered_questions WHERE conversation_id=$1', [goesOn.id])).rows).toEqual([{ question: 'Something new' }]);
  });

  it('a late look that fails for good says nothing: the chat was cleared', async () => {
    const c = await chat();
    await message(c.id);
    await requestChatDelete(asAdmin, c.id, 'clear');
    expect(await work(c.id)).toBe('cleared');
    const [job] = await jobsOf(c.id);
    h.failExports = true;
    await expect(handleJob({ id: job.id, type: CHAT_DELETE_JOB, tenant_id: A, payload: job.payload, attempts: 8, max_attempts: 8, lease_token: randomUUID() })).rejects.toThrow('database down');
    expect(await count('notifications WHERE account_id=$1 AND conversation_id=$2', [A, c.id])).toBe(0);
    expect((await q('SELECT action FROM audit_logs WHERE resource_id=$1 ORDER BY created_at', [c.id])).rows.map((row) => row.action)).toEqual(['inbox.chat_clear_requested', 'inbox.chat_cleared']);
    await q('DELETE FROM jobs WHERE id=$1', [job.id]);
  });

  it('counts removed messages and their customers until the month ends', async () => {
    const read = async () => {
      resetOutboundCacheForTests();
      await q("UPDATE usage_counters SET updated_at='2020-01-01' WHERE account_id=$1 AND metric='monthly_active_contacts'", [A]);
      return withTenant(asAdmin, async (tx) => [await outboundMessagesCommitted(tx, A), await outboundMessagesThisMonth(tx, A), await monthlyActiveContacts(tx, A)]);
    };
    const start = await read();
    const cleared = await chat(), deleted = await chat();
    for (const c of [cleared, deleted]) {
      await message(c.id, { sender: 'agent', minutesAgo: 0 });
      await message(c.id, { sender: 'bot', minutesAgo: 0 });
      await message(c.id, { minutesAgo: 0 });
      await message(c.id, { sender: 'agent', minutesAgo: 60 * 24 * 40 });
    }
    const full = start.map((n, i) => n + (i === 2 ? 2 : 4));
    expect(await read()).toEqual(full);
    await requestChatDelete(asAdmin, cleared.id, 'clear');
    const [job] = await jobsOf(cleared.id);
    await work(cleared.id);
    expect(await read()).toEqual(full);
    // A repeated job counts nothing twice.
    await runChatDelete(A, job.payload, job.id);
    await requestChatDelete(asAdmin, deleted.id, 'delete');
    await work(deleted.id);
    expect(await read()).toEqual(full);
    // The customer writes again: still one active contact.
    await arrive(cleared, 'Hi');
    expect(await read()).toEqual(full);
  });

  it('removes the copies first; when it gives up, the member who asked is told and it is audited', async () => {
    const c = await chat();
    const photo = await file('inbound/gives-up.png');
    await message(c.id, { media: photo.url });
    await q("INSERT INTO ai_suggestions(account_id,conversation_id,kind,prompt_version,created_by,output) VALUES($1,$2,'reply','v1',$3,$4)", [A, c.id, adminA, JSON.stringify({ text: SECRET })]);
    await requestChatDelete(asAdmin, c.id, 'delete');
    const [job] = await jobsOf(c.id);
    h.failOn = 'gives-up';
    const attempt = (attempts: number) => handleJob({ id: job.id, type: CHAT_DELETE_JOB, tenant_id: A, payload: job.payload, attempts, max_attempts: 8, lease_token: randomUUID() });
    const told = () => q("SELECT title, body, link FROM notifications WHERE account_id=$1 AND user_id=$2 AND conversation_id=$3", [A, adminA, c.id]);
    await expect(attempt(7)).rejects.toThrow('storage down');
    expect((await told()).rows).toEqual([]);
    // Only the message itself still has the text.
    expect(await whereIsSecret()).toEqual(['messages']);
    expect(await one('SELECT last_message_text, ai_handoff_summary, unread_count FROM conversations WHERE id=$1', [c.id])).toEqual({ last_message_text: null, ai_handoff_summary: null, unread_count: 0 });
    await expect(attempt(8)).rejects.toThrow('storage down');
    expect((await told()).rows).toEqual([{ title: 'A chat could not be deleted completely', body: expect.stringContaining('Ask for it once more'), link: `/inbox?c=${c.id}` }]);
    expect((await q("SELECT user_id, metadata FROM audit_logs WHERE resource_id=$1 AND action='inbox.chat_delete_failed'", [c.id])).rows)
      .toEqual([{ user_id: adminA, metadata: { requested_at: job.payload.requestedAt } }]);
    // Asked again with storage back: the notice goes with the chat.
    h.failOn = null;
    await q("UPDATE jobs SET status='failed' WHERE id=$1", [job.id]);
    await requestChatDelete(asAdmin, c.id, 'delete');
    expect(await work(c.id)).toBe('deleted');
    expect((await told()).rows).toEqual([]);
  });

  it('Needs review still knows the customer of an unclear send', async () => {
    for (const action of ['clear', 'delete'] as const) {
      const c = await chat();
      const m = await message(c.id);
      const reply = await one("INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at,status,claimed_at) VALUES($1,$2,'whatsapp',$3,'Later',now(),'unknown',now()) RETURNING id", [A, c.id, adminA]);
      const keys = [`ai-reply:${m.message_id}`, `ai-handoff:${m.message_id}`, `crm:${randomUUID()}:${m.id}:chat_log`, `inbox-template:${c.id}:${randomUUID()}`,
        `inbox:${c.id}:${adminA}:${randomUUID()}`, `scheduled-reply:${reply.id}`, `wait-reply:${m.id}`];
      const ids: string[] = [];
      for (const key of keys) ids.push((await one("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown') RETURNING id", [A, `${A}:${key}`])).id);
      const listed = async () => {
        const { items } = await listNeedsReview(asAdmin, { pageSize: 50 });
        return ids.map((id) => { const item = items.find((i) => i.id === id); return [item?.contact?.id, item?.conversation_id]; });
      };
      await requestChatDelete(asAdmin, c.id, action);
      await work(c.id);
      expect(await listed()).toEqual(keys.map(() => [c.contactId, action === 'clear' ? c.id : null]));
      expect(await whereIsSecret()).toEqual([]);
      if (action === 'clear') continue;
      const keep = await chat();
      await q("UPDATE contacts SET phone=(SELECT regexp_replace(phone,'^91','910') FROM contacts WHERE id=$2) WHERE id=$1", [c.contactId, keep.contactId]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      await mergeContacts(asAdmin, keep.contactId, c.contactId);
      expect(await listed()).toEqual(keys.map(() => [keep.contactId, null]));
    }
  });

  it('removes a file that only two chats cleared together use, and keeps one a product delivers', async () => {
    const first = await chat(), second = await chat();
    const shared = await file('both.png'), card = await file('both-card.png'), paid = await file('ebook.pdf');
    for (const c of [first, second]) {
      await message(c.id, { sender: 'agent', media: shared.url });
      await message(c.id, { sender: 'agent', payload: { header: { image: { link: card.url } } } });
    }
    await message(first.id, { sender: 'agent', media: paid.url });
    await q(`INSERT INTO shop_products(account_id,name,slug,is_digital,digital_media_id) SELECT $1,'E-book',$3,true,id FROM media_objects WHERE account_id=$1 AND object_key=$2`, [A, paid.key, `ebook-${seed}`]);
    await requestChatDelete(asAdmin, first.id, 'clear');
    await requestChatDelete(asAdmin, second.id, 'clear');
    await work(first.id);
    // Not left for the other one: both may be at their files at the same moment.
    expect([...h.removed].sort()).toEqual([card.key, shared.key].sort());
    expect(await work(second.id)).toBe('cleared');
  });

  it('empties the raw Instagram deliveries of the removed messages only', async () => {
    const c = await chat('instagram');
    const m = await message(c.id);
    const receipt = async (mid: string) => (await one(`INSERT INTO webhook_receipts(provider,dedupe_key,payload,status) VALUES('meta_instagram',$1,$2,'processed') RETURNING id`,
      [randomUUID(), JSON.stringify({ entry: [{ messaging: [{ message: { mid, text: SECRET } }] }] })])).id;
    const own = await receipt(m.message_id), other = await receipt(`mid.${seed}.other`);
    await requestChatDelete(asAdmin, c.id, 'clear');
    await work(c.id);
    expect((await one('SELECT payload FROM webhook_receipts WHERE id=$1', [own])).payload).toEqual({});
    expect((await one('SELECT payload FROM webhook_receipts WHERE id=$1', [other])).payload).not.toEqual({});
    await q('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [[own, other]]);
  });

  it('refuses a damaged job', async () => {
    await expect(runChatDelete(A, { conversationId: randomUUID(), action: 'clear', cutoff: '1; DROP', requestedAt: 'x' }, randomUUID())).rejects.toThrow('Invalid chat delete job');
  });
});
