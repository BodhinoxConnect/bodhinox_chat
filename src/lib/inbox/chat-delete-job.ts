// "Clear messages" and "Delete chat" (A01 feature 225): the accepted request and the worker's part.
//
// requestChatDelete (app role, POST /api/conversations/{id}/erase) runs in one transaction before the request is
// acknowledged: it fixes the cut-off (the newest message of that moment), stops what is running in the chat (chatbot
// flows and waiting automations), queues the inbox.chat_delete job and writes the audit row.
//
// runChatDelete (worker) removes up to the cut-off, in batches of BATCH messages: first the stored files nothing else
// uses, then the rows with their reactions and transcripts (cascade). A pass is cut after BUDGET_MS and goes on as a new
// job. Every step repeats safely, so a retry goes on where a crash stopped. The last transaction removes the copies of
// the text in other tables, then resets the chat's preview (clear) or deletes the chat (delete). It shares the
// conversation's lane, so it never runs beside inbound.actions of the same chat.
//
// Kept: messages newer than the cut-off (a deleted chat then stays as the new chat, holding only those); the contact;
// orders, tickets, tasks, deals, payments, appointments, calls, form answers and campaign records, which only lose the
// link. outbound_intents rows stay, so Needs review still works and nothing is sent twice; the finished jobs that could
// have sent again are gone. A message still going out is waited for (SENDING_WAIT_MINUTES), then counts as unclear and
// is removed like any other. Logs and audit rows carry ids and codes only.

import { Prisma } from '@prisma/client';

import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole, isAccountRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { INSTAGRAM_WEBHOOK_PROVIDER } from '@/lib/instagram/webhook';
import { conversationLaneKey } from '@/lib/jobs/lanes';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { expireMessageLogExports, parseMediaUrl } from '@/lib/privacy/contact-erasure';
import { mediaObjectUrl } from '@/lib/storage/client';
import { removeMedia, storageConfigured } from '@/lib/storage/server';
import { decrypt } from '@/lib/whatsapp/encryption';
import { isChatDeleteAction, type ChatDeleteAction } from './chat-delete';
import { removeChatExportsOfDeletedChats } from './chat-export-storage';
import { HIDDEN_PREVIEW } from './hidden-message';
import { findMediaReferences } from './media-library';
import { summaryNoteId } from './resolve-summary';
import { conversationVisible } from './visibility-sql';

export const CHAT_DELETE_JOB = 'inbox.chat_delete';
const BATCH = 200;
/** One pass; the rest is queued again, so a long chat never holds a worker slot or outlives its lease. */
const BUDGET_MS = 20_000;
/** A message still marked as sending this long after it was written has an unclear outcome. */
const SENDING_WAIT_MINUTES = 10;
const SENDING_RECHECK_SECONDS = 60;
const MEDIA_BUCKET = 'chat-media';
/** Raw Instagram deliveries are kept about this long (data retention). */
const RECEIPT_DAYS = 31;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENDED_REASON = { clear: 'chat_cleared', delete: 'chat_deleted' } as const;

interface Request {
  accountId: string; conversationId: string; action: ChatDeleteAction;
  /** messages.arrival_sequence of the newest message when the request was accepted. */
  cutoff: string;
  requestedAt: string; requestedBy: string | null;
}

/** Queues the request in one transaction. False when the chat is not in this workspace. */
export async function requestChatDelete(ctx: TenantContext & { userId: string }, conversationId: string, action: ChatDeleteAction): Promise<boolean> {
  // The route checks the role too: an agent never gets here.
  if (!isAccountRole(ctx.role) || !hasMinRole(ctx.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
  return withTenant(ctx, async (tx) => {
    // The same lock an incoming message takes: a message is either before the cut-off or after it.
    const [chat] = await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM conversations c
      WHERE c.account_id=${ctx.accountId}::uuid AND c.id=${conversationId}::uuid AND ${conversationVisible('c')} FOR UPDATE OF c`;
    if (!chat) return false;
    const [at] = await tx.$queryRaw<{ cutoff: string; requested_at: string }[]>`SELECT COALESCE(max(arrival_sequence),0)::text AS cutoff, now()::text AS requested_at
      FROM messages WHERE account_id=${ctx.accountId}::uuid AND conversation_id=${chat.id}::uuid`;
    const request: Request = { accountId: ctx.accountId, conversationId: chat.id, action, cutoff: at.cutoff, requestedAt: at.requested_at, requestedBy: ctx.userId };
    await stopRunning(tx, request);
    await queue(tx, request, 0, null);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${`inbox.chat_${action}_requested`},${chat.id},'{}'::jsonb)`;
    return true;
  });
}

async function queue(tx: TenantTransaction, r: Request, delaySeconds: number, dedupeKey: string | null): Promise<void> {
  const { accountId, ...payload } = r;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts,lane_key)
    VALUES(${CHAT_DELETE_JOB},${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${dedupeKey},now() + make_interval(secs => ${delaySeconds}::int),
      ${LONG_RETRY_ATTEMPTS},${conversationLaneKey(r.conversationId)})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** Ends the flow runs and the waiting automation steps that were in the chat when the request was accepted. */
async function stopRunning(tx: TenantTransaction, r: Request): Promise<void> {
  await tx.$executeRaw`UPDATE flow_runs SET status='cancelled', ended_at=now(), end_reason=${ENDED_REASON[r.action]}, wait_until=NULL
    WHERE account_id=${r.accountId}::uuid AND conversation_id=${r.conversationId}::uuid AND status='active' AND started_at<=${r.requestedAt}::timestamptz`;
  await tx.$executeRaw`WITH expired AS (
      UPDATE automation_pending_executions SET status='expired'
      WHERE account_id=${r.accountId}::uuid AND status IN ('pending','awaiting_reply') AND created_at<=${r.requestedAt}::timestamptz
        AND context->>'conversation_id'=${r.conversationId}
      RETURNING log_id)
    UPDATE automation_logs l SET error_message=${r.action === 'clear' ? 'The chat was cleared while waiting' : 'The chat was deleted while waiting'}
    FROM expired e WHERE l.account_id=${r.accountId}::uuid AND l.id=e.log_id`;
}

function parseRequest(accountId: string, p: Record<string, unknown>): Request {
  if (!UUID.test(accountId) || typeof p.conversationId !== 'string' || !UUID.test(p.conversationId) || !isChatDeleteAction(p.action)
    || typeof p.cutoff !== 'string' || !/^\d{1,19}$/.test(p.cutoff) || typeof p.requestedAt !== 'string' || !/^\d{4}-\d{2}-\d{2} [\d:.+-]+$/.test(p.requestedAt))
    throw new Error('Invalid chat delete job');
  return { accountId, conversationId: p.conversationId, action: p.action, cutoff: p.cutoff, requestedAt: p.requestedAt,
    requestedBy: typeof p.requestedBy === 'string' && UUID.test(p.requestedBy) ? p.requestedBy : null };
}

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>, timeoutMs?: number): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma(), { timeoutMs });

/** SQL: message m is still going out, so its outcome is not known yet. */
const GOING_OUT = Prisma.sql`(COALESCE(m.status,'')='sending' AND m.created_at > now() - make_interval(mins => ${SENDING_WAIT_MINUTES}::int))`;
/** SQL: message m is one this request removes now. */
const doomed = (r: Request) => Prisma.sql`(m.conversation_id=${r.conversationId}::uuid AND m.arrival_sequence<=${r.cutoff}::bigint AND NOT ${GOING_OUT})`;

export type ChatDeleteResult = 'cleared' | 'deleted' | 'kept_new_messages' | 'continued' | 'gone';

export async function runChatDelete(accountId: string, payload: Record<string, unknown>, jobId: string, assertLease: () => void = () => {},
  budgetMs = BUDGET_MS): Promise<ChatDeleteResult> {
  const r = parseRequest(accountId, payload);
  const deadline = Date.now() + budgetMs;
  const chat = await worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ channel: string | null }[]>`SELECT channel FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${r.conversationId}::uuid`;
    if (!row) return null;
    await stopRunning(tx, r);
    // A reply waiting for its time must not go out into a chat that is being deleted.
    if (r.action === 'delete') await tx.$executeRaw`DELETE FROM scheduled_replies WHERE account_id=${accountId}::uuid
      AND conversation_id=${r.conversationId}::uuid AND status='pending' AND created_at<=${r.requestedAt}::timestamptz`;
    return row;
  });
  if (!chat) return 'gone';

  for (;;) {
    assertLease();
    if (Date.now() >= deadline) {
      await worker(accountId, (tx) => queue(tx, r, 0, `chat-delete:${jobId}:next`));
      return 'continued';
    }
    const messages = await worker(accountId, (tx) => tx.$queryRaw<DoomedMessage[]>`
      SELECT m.id::text AS id, m.message_id, m.media_url, m.created_at,
        CASE WHEN strpos(m.interactive_payload::text,'/api/media/object?')>0 THEN m.interactive_payload::text END AS payload_with_media
      FROM messages m WHERE m.account_id=${accountId}::uuid AND ${doomed(r)} ORDER BY m.created_at, m.id LIMIT ${BATCH}`);
    if (!messages.length) break;
    await removeFiles(r, messages, assertLease);
    assertLease();
    await removeMessages(r, messages, chat.channel === 'instagram');
  }

  const [waiting] = await worker(accountId, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM messages m
    WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${r.conversationId}::uuid AND m.arrival_sequence<=${r.cutoff}::bigint`);
  if (waiting.n > 0) {
    await worker(accountId, (tx) => queue(tx, r, SENDING_RECHECK_SECONDS, `chat-delete:${jobId}:next`));
    return 'continued';
  }

  // Prepared files that can quote the chat: its own exports and the workspace's message log exports.
  if (await removeChatExportsOfDeletedChats(accountId, r.conversationId)) console.error('[chat-delete] chat export files left for the sweep');
  await expireMessageLogExports(accountId);
  const failedPayloads = await failedWebhookPayloads(r);
  assertLease();
  return worker(accountId, (tx) => finish(tx, r, jobId, failedPayloads), 120_000);
}

interface DoomedMessage { id: string; message_id: string | null; media_url: string | null; created_at: Date; payload_with_media: string | null }

/** Deletes the batch's stored files, except one that anything else still uses. */
async function removeFiles(r: Request, messages: DoomedMessage[], assertLease: () => void): Promise<void> {
  const { accountId } = r;
  const urls = messages.flatMap((m) => [...(m.media_url ? [m.media_url] : []), ...(m.payload_with_media?.match(/\/api\/media\/object\?[^"\\\s]+/g) ?? [])]);
  const own = new Map<string, Set<string>>();
  for (const url of urls) {
    const ref = parseMediaUrl(url);
    if (!ref || ref.bucket !== MEDIA_BUCKET || !ref.key.startsWith(`account-${accountId}/`)) continue;
    own.set(ref.key, (own.get(ref.key) ?? new Set([mediaObjectUrl(MEDIA_BUCKET, ref.key)])).add(url));
  }
  if (!own.size) return;
  const keys = [...own.keys()];
  const kept = new Set((await worker(accountId, (tx) => tx.$queryRaw<{ key: string }[]>`
    SELECT object_key AS key FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_BUCKET} AND object_key=ANY(${keys}::text[])
      AND (in_library OR retain_until > now())
    UNION SELECT u.key FROM unnest(${keys.flatMap((k) => [...own.get(k)!].map(() => k))}::text[], ${keys.flatMap((k) => [...own.get(k)!])}::text[]) AS u(key,url)
      WHERE EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.media_url LIKE '/api/media/object?%'
        AND md5(m.media_url)=md5(u.url) AND m.media_url=u.url AND NOT ${doomed(r)})
    -- A picture inside a card or button message. Files customers sent are never in one.
    UNION SELECT k FROM unnest(${keys.filter((k) => !k.startsWith(`account-${accountId}/inbound/`))}::text[]) AS k
      WHERE EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.interactive_payload IS NOT NULL
        AND (strpos(m.interactive_payload::text,k)>0 OR strpos(m.interactive_payload::text,replace(k,'/','%2F'))>0)
        AND NOT ${doomed(r)})
    UNION SELECT k FROM unnest(${keys}::text[]) AS k WHERE
      EXISTS (SELECT 1 FROM sequence_messages s WHERE s.account_id=${accountId}::uuid AND (strpos(COALESCE(s.wa_media_url,''),k)>0
        OR strpos(COALESCE(s.wa_media_url,''),replace(k,'/','%2F'))>0))
      OR EXISTS (SELECT 1 FROM broadcasts b WHERE b.account_id=${accountId}::uuid AND (strpos(COALESCE(b.awaiting_header_media_url,''),k)>0
        OR strpos(COALESCE(b.awaiting_header_media_url,''),replace(k,'/','%2F'))>0))`, 60_000)).map((row) => row.key));
  const stored = storageConfigured();
  for (const key of keys) {
    if (kept.has(key)) continue;
    assertLease();
    // Templates, flows, automations, quick replies, products, forms, campaigns, website chat, AI agents.
    const used = await worker(accountId, (tx) => findMediaReferences(tx, accountId, MEDIA_BUCKET, key, new Date(), false));
    if (used.length) continue;
    if (stored) await removeMedia({ accountId, role: 'owner' }, MEDIA_BUCKET, key, true);
    else await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM media_objects
      WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_BUCKET} AND object_key=${key}`);
  }
}

async function removeMessages(r: Request, messages: DoomedMessage[], instagram: boolean): Promise<void> {
  const { accountId } = r;
  const ids = messages.map((m) => m.id);
  const providerIds = messages.flatMap((m) => (m.message_id ? [m.message_id] : []));
  const oldest = new Date(Math.min(...messages.map((m) => m.created_at.getTime())) - 86_400_000);
  await worker(accountId, async (tx) => {
    // What the message would still start: its job holds the text too. Same lane, so none is running.
    await tx.$executeRaw`DELETE FROM jobs WHERE tenant_id=${accountId}::uuid AND type='inbound.actions' AND dedupe_key=ANY(${ids.map((id) => `inbound:${id}`)}::text[])`;
    await tx.$executeRaw`DELETE FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${r.conversationId}::uuid AND id=ANY(${ids}::uuid[])`;
    // The realtime events this transaction wrote hold each row once more; the last step tells the browsers once.
    await tx.$executeRaw`DELETE FROM outbox_events WHERE account_id=${accountId}::uuid AND created_at=now()
      AND event_type IN ('messages.DELETE','message_reactions.DELETE') AND payload->'old'->>'conversation_id'=${r.conversationId}`;
    // Raw Instagram deliveries keep the text for days after they were processed; the row stays, so a repeat is still known.
    if (instagram && providerIds.length) await tx.$executeRaw`UPDATE webhook_receipts SET payload='{}'::jsonb
      WHERE provider=${INSTAGRAM_WEBHOOK_PROVIDER} AND status='processed' AND created_at > now() - make_interval(days => ${RECEIPT_DAYS}::int)
        AND created_at >= ${oldest} AND EXISTS (SELECT 1 FROM jsonb_path_query(payload,'$.**.mid') AS x WHERE x #>> '{}' = ANY(${providerIds}::text[]))`;
  }, 60_000);
}

/** Failed webhook bodies are encrypted: the ones naming this chat are found by reading them. Ids only leave here. */
async function failedWebhookPayloads(r: Request): Promise<string[]> {
  const rows = await worker(r.accountId, (tx) => tx.$queryRaw<{ id: string; payload_encrypted: string }[]>`
    SELECT id::text AS id, payload_encrypted FROM webhook_failed_payloads WHERE account_id=${r.accountId}::uuid`);
  return rows.filter((row) => {
    try { return decrypt(row.payload_encrypted).includes(r.conversationId); } catch { return false; }
  }).map((row) => row.id);
}

/** The copies of the text in other tables, then the chat itself. All or nothing. */
async function finish(tx: TenantTransaction, r: Request, jobId: string, failedPayloads: string[]): Promise<ChatDeleteResult> {
  const { accountId, conversationId } = r;
  const chat = Prisma.sql`account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid`;
  const [row] = await tx.$queryRaw<{ reopened_count: number }[]>`SELECT COALESCE(reopened_count,0)::int AS reopened_count FROM conversations
    WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`;
  if (!row) return 'gone';
  // Only messages newer than the cut-off are left. With one, the chat stays: it is the new chat.
  const [newest] = await tx.$queryRaw<{ preview: string; at: Date }[]>`SELECT created_at AS at,
      CASE WHEN hidden_at IS NOT NULL THEN ${HIDDEN_PREVIEW} ELSE COALESCE(NULLIF(content_text,''),'[' || content_type || ']') END AS preview
    FROM messages WHERE ${chat} ORDER BY created_at DESC, arrival_sequence DESC LIMIT 1`;
  /** SQL: no message of the chat has this value any more. */
  const removed = (column: Prisma.Sql, value: Prisma.Sql) => Prisma.sql`NOT EXISTS (SELECT 1 FROM messages k
    WHERE k.account_id=${accountId}::uuid AND k.conversation_id=${conversationId}::uuid AND ${column}=${value})`;

  // What the AI kept.
  await tx.$executeRaw`DELETE FROM ai_suggestions WHERE ${chat}`;
  await tx.$executeRaw`DELETE FROM ai_assessments WHERE ${chat}`;
  await tx.$executeRaw`DELETE FROM ai_unanswered_questions WHERE ${chat}`;
  await tx.$executeRaw`DELETE FROM ai_reply_events WHERE ${chat} AND ${removed(Prisma.sql`k.message_id`, Prisma.sql`ai_reply_events.inbound_message_id`)}`;
  await tx.$executeRaw`DELETE FROM conversation_notes WHERE ${chat} AND id=ANY(${
    Array.from({ length: row.reopened_count + 1 }, (_, cycle) => summaryNoteId(accountId, conversationId, cycle))}::uuid[])`;
  // Scheduled replies that are over hold their text; one still waiting stays with a cleared chat.
  await tx.$executeRaw`DELETE FROM scheduled_replies WHERE ${chat} AND status NOT IN ('pending','sending')`;

  // Flow answers and automation contexts. A failed run cannot be replayed without its answers.
  await tx.$executeRaw`UPDATE outbound_intents SET result=result - 'text' WHERE account_id=${accountId}::uuid
    AND split_part(idempotency_key,':',2)='flow' AND jsonb_typeof(result)='object' AND result->>'text' IS NOT NULL
    AND split_part(idempotency_key,':',3) IN (SELECT id::text FROM flow_runs WHERE ${chat} AND status<>'active' AND started_at<=${r.requestedAt}::timestamptz)`;
  await tx.$executeRaw`UPDATE flow_runs SET vars='{}'::jsonb, end_reason=CASE WHEN status='failed' THEN ${ENDED_REASON[r.action]} ELSE end_reason END
    WHERE ${chat} AND status<>'active' AND started_at<=${r.requestedAt}::timestamptz`;
  await tx.$executeRaw`UPDATE automation_pending_executions SET context='{}'::jsonb WHERE account_id=${accountId}::uuid
    AND context->>'conversation_id'=${conversationId} AND status NOT IN ('pending','running','awaiting_reply')`;

  // Alerts: an automation's notice can quote the customer. A deleted chat's alerts all go; so do their queued copies.
  const alerts = Prisma.sql`SELECT id FROM notifications WHERE ${chat} ${r.action === 'clear' || newest ? Prisma.sql`AND type='automation_notice'` : Prisma.empty}`;
  await tx.$executeRaw`DELETE FROM notification_email_queue WHERE account_id=${accountId}::uuid AND notification_id IN (${alerts})`;
  await tx.$executeRaw`DELETE FROM notification_push_queue WHERE account_id=${accountId}::uuid AND notification_id IN (${alerts})`;
  await tx.$executeRaw`DELETE FROM notifications WHERE account_id=${accountId}::uuid AND id IN (${alerts})`;

  // Jobs that hold the text or would still answer a removed message.
  await tx.$executeRaw`DELETE FROM jobs WHERE tenant_id=${accountId}::uuid AND status<>'running' AND id<>${jobId}::uuid AND (
    (type IN ('inbound.actions','ai.auto_reply_burst','ai.auto_reply_retry','ai.voice_followup') AND payload->>'conversationId'=${conversationId}
      AND ${removed(Prisma.sql`k.id::text`, Prisma.sql`jobs.payload->>'messageId'`)})
    OR (type='webhook.delivery' AND strpos(COALESCE(payload->>'payload',''),${conversationId})>0 AND (
      (payload->>'event'='flow.completed' AND created_at<=${r.requestedAt}::timestamptz)
      OR (payload->>'event'='message.received' AND NOT EXISTS (SELECT 1 FROM messages k WHERE k.account_id=${accountId}::uuid
        AND k.conversation_id=${conversationId}::uuid AND k.message_id IS NOT NULL AND strpos(jobs.payload->>'payload',k.message_id)>0)))))`;
  if (failedPayloads.length) await tx.$executeRaw`DELETE FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid AND id=ANY(${failedPayloads}::uuid[])`;

  let result: ChatDeleteResult;
  if (r.action === 'delete' && !newest) {
    // The one link without its own rule on delete.
    await tx.$executeRaw`UPDATE deals SET conversation_id=NULL WHERE ${chat}`;
    await tx.$executeRaw`DELETE FROM notification_push_queue WHERE ${chat}`;
    await tx.$executeRaw`DELETE FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
    result = 'deleted';
  } else {
    if (r.action === 'delete') {
      const before = Prisma.sql`${chat} AND created_at<=${r.requestedAt}::timestamptz`;
      await tx.$executeRaw`DELETE FROM conversation_notes WHERE ${before}`;
      await tx.$executeRaw`DELETE FROM conversation_label_links WHERE ${before}`;
      await tx.$executeRaw`DELETE FROM conversation_favourites WHERE ${before}`;
      await tx.$executeRaw`DELETE FROM conversation_reminders WHERE ${before}`;
    }
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${newest?.preview ?? null}, last_message_at=COALESCE(${newest?.at ?? null}::timestamptz,last_message_at),
      ai_handoff_summary=NULL, updated_at=now(),
      unread_count=LEAST(COALESCE(unread_count,0),(SELECT count(*)::int FROM messages WHERE ${chat} AND sender_type='customer'))
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
    result = r.action === 'delete' ? 'kept_new_messages' : 'cleared';
  }

  // The realtime copies of the removed rows, including the events just written, then one event the open inboxes act on.
  const field = (name: string) => Prisma.sql`COALESCE(payload->'old'->>${name}::text,payload->'new'->>${name}::text)`;
  await tx.$executeRaw`DELETE FROM outbox_events WHERE account_id=${accountId}::uuid AND (
    (split_part(event_type,'.',1)='conversations' AND ${field('id')}=${conversationId})
    OR (${field('conversation_id')}=${conversationId} AND (${result === 'deleted'}
      OR split_part(event_type,'.',1)='notifications'
      OR (split_part(event_type,'.',1)='messages' AND ${removed(Prisma.sql`k.id::text`, field('id'))})
      OR (split_part(event_type,'.',1)='message_reactions' AND ${removed(Prisma.sql`k.id::text`, field('message_id'))})
      OR (split_part(event_type,'.',1)='conversation_notes' AND NOT EXISTS (SELECT 1 FROM conversation_notes n
        WHERE n.account_id=${accountId}::uuid AND n.id::text=${field('id')})))))`;
  if (result === 'deleted') await tx.$executeRaw`INSERT INTO outbox_events(account_id,event_type,payload) VALUES(${accountId}::uuid,'conversations.DELETE',
    jsonb_build_object('table','conversations','eventType','DELETE','new',NULL,'old',jsonb_build_object('id',${conversationId}::text,'account_id',${accountId}::text)))`;
  else {
    // A message event without a message id: every loaded message of the chat is stale (inbox-view.tsx).
    await tx.$executeRaw`INSERT INTO outbox_events(account_id,event_type,payload) VALUES(${accountId}::uuid,'messages.DELETE',
      jsonb_build_object('table','messages','eventType','DELETE','new',NULL,'old',jsonb_build_object('conversation_id',${conversationId}::text,'account_id',${accountId}::text)))`;
    await tx.$executeRaw`INSERT INTO outbox_events(account_id,event_type,payload) SELECT account_id,'conversations.UPDATE',
      jsonb_build_object('table','conversations','eventType','UPDATE','new',to_jsonb(c),'old',NULL) FROM conversations c
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`;
  }
  const metadata = { requested_at: r.requestedAt, ...(result === 'kept_new_messages' ? { kept_new_messages: true } : {}) };
  // A job repeated after this commit writes no second row.
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    SELECT ${accountId}::uuid,${r.requestedBy}::uuid,${r.action === 'clear' ? 'inbox.chat_cleared' : 'inbox.chat_deleted'},${conversationId}::text,${JSON.stringify(metadata)}::jsonb
    WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE account_id=${accountId}::uuid AND resource_id=${conversationId}::text
      AND action IN ('inbox.chat_cleared','inbox.chat_deleted') AND metadata->>'requested_at'=${r.requestedAt})`;
  return result;
}
