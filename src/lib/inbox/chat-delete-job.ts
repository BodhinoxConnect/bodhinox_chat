// "Clear messages" and "Delete chat" (A01 feature 225): the accepted request and the worker's part.
//
// requestChatDelete (app role, POST /api/conversations/{id}/erase) runs in one transaction before the request is
// acknowledged: it fixes the cut-off (the newest message of that moment), stops what is running in the chat (chatbot
// flows and waiting automations), queues the inbox.chat_delete job and writes the audit row.
//
// runChatDelete (worker) starts START_DELAY_SECONDS later: a WhatsApp send stores its message only after Meta took it, and
// such a message must find its chat. A STOP still waiting in a job of the chat is recorded before that job goes. It first
// removes the copies of the text in other tables, so a job that cannot finish leaves only the messages it had no time for.
// Then it removes up to the cut-off, in batches of BATCH messages: first the stored files nothing else uses, then the rows
// with their reactions, transcripts and translations (cascade). A pass is cut after BUDGET_MS and goes on as a new job (step 'more'). Every step
// repeats safely, so a retry goes on where a crash stopped.
// The last transaction removes the copies again, then resets the chat's preview (clear) or deletes the chat (delete), and
// queues one more look (step 'tidy') for what was written meanwhile: a late preview, an AI answer, a job. That look may be
// tried again for hours, so it takes only what was written up to `until`. When the last attempt fails, the member who asked
// is told and it is audited; not for the late look: the chat was cleared by then.
//
// It has a lane key of its own: two requests for a chat run one after the other, and the chat's inbound.actions never wait
// for them. A contact merge does (chat-delete-guard.ts).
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
import { STORY_REPLY_PREFIX } from '@/lib/ai/context';
import { removeCountedMessages } from '@/lib/billing/usage';
import { FIRST_MESSAGE_CHARS } from '@/lib/contacts/first-message';
import { getT } from '@/lib/i18n/translate';
import { INSTAGRAM_WEBHOOK_PROVIDER } from '@/lib/instagram/webhook';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { expireMessageLogExports, parseMediaUrl } from '@/lib/privacy/contact-erasure';
import { mediaObjectUrl } from '@/lib/storage/client';
import { removeMedia, storageConfigured } from '@/lib/storage/server';
import { decrypt } from '@/lib/whatsapp/encryption';
import { isChatDeleteAction, type ChatDeleteAction } from './chat-delete';
import { assertChatNotMoving, CHAT_DELETE_JOB } from './chat-delete-guard';
import { removeChatExportsOfDeletedChats } from './chat-export-storage';
import { HIDDEN_PREVIEW } from './hidden-message';
import { API_MEDIA_SUBFOLDER, findMediaReferences } from './media-library';
import { recordWaitingStops } from './message-edit';
import { createNotification } from './notify';
import { summaryNoteId } from './resolve-summary';
import { conversationVisible } from './visibility-sql';

export { CHAT_DELETE_JOB };
/** Long enough for a send that was going out to be stored (a Meta call ends after at most 15 s; a number is tried up to three ways). */
const START_DELAY_SECONDS = 60;
/** The look for late copies: after the slowest AI answer that was already being written. */
const TIDY_DELAY_SECONDS = 180;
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
/** Stored step results that can hold text of the chat; part 3 of the key is the flow run. The goal steps answer under a prefix of their own. */
const RUN_RESULTS = ['flow', 'flow-ai', 'flow-ai-goal', 'flow-api', 'ai-goal-extract'];
const ENDED_REASON = { clear: 'chat_cleared', delete: 'chat_deleted' } as const;

interface Request {
  accountId: string; conversationId: string; action: ChatDeleteAction;
  /** messages.arrival_sequence of the newest message when the request was accepted. */
  cutoff: string;
  requestedAt: string; requestedBy: string | null;
  /** 'more': goes on with the messages; 'tidy': only looks for copies written late. Absent: the first job. */
  step?: 'more' | 'tidy';
  /** With 'tidy': copies written from this moment on belong to newer messages. */
  until?: string;
}

/** Queues the request in one transaction. False when the chat is not in this workspace; ChatBusyError while a contact merge moves it. */
export async function requestChatDelete(ctx: TenantContext & { userId: string }, conversationId: string, action: ChatDeleteAction): Promise<boolean> {
  // The route checks the role too: an agent never gets here.
  if (!isAccountRole(ctx.role) || !hasMinRole(ctx.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
  return withTenant(ctx, async (tx) => {
    await assertChatNotMoving(tx, conversationId);
    // The same lock an incoming message takes: a message is either before the cut-off or after it.
    const [chat] = await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM conversations c
      WHERE c.account_id=${ctx.accountId}::uuid AND c.id=${conversationId}::uuid AND ${conversationVisible('c')} FOR UPDATE OF c`;
    if (!chat) return false;
    const [at] = await tx.$queryRaw<{ cutoff: string; requested_at: string }[]>`SELECT COALESCE(max(arrival_sequence),0)::text AS cutoff, now()::text AS requested_at
      FROM messages WHERE account_id=${ctx.accountId}::uuid AND conversation_id=${chat.id}::uuid`;
    const request: Request = { accountId: ctx.accountId, conversationId: chat.id, action, cutoff: at.cutoff, requestedAt: at.requested_at, requestedBy: ctx.userId };
    await stopRunning(tx, request);
    // A04: a repeat ends with the request, or the messages it makes until the job runs would keep the chat. One going out right now
    // makes no next one (scheduled-repeats.ts).
    if (action === 'delete') await tx.$executeRaw`UPDATE scheduled_replies SET status='cancelled' WHERE account_id=${ctx.accountId}::uuid
      AND conversation_id=${chat.id}::uuid AND repeat_rule IS NOT NULL AND status IN ('pending','paused')`;
    await queue(tx, request, START_DELAY_SECONDS, null);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${`inbox.chat_${action}_requested`},${chat.id},'{}'::jsonb)`;
    return true;
  });
}

async function queue(tx: TenantTransaction, r: Request, delaySeconds: number, dedupeKey: string | null): Promise<void> {
  const { accountId, ...payload } = r;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts,lane_key)
    VALUES(${CHAT_DELETE_JOB},${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${dedupeKey},now() + make_interval(secs => ${delaySeconds}::int),
      ${LONG_RETRY_ATTEMPTS},${`chat-delete:${r.conversationId}`})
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

/** A moment as PostgreSQL writes it. */
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2} [\d:.+-]+$/.test(value);

function parseRequest(accountId: string, p: Record<string, unknown>): Request {
  if (!UUID.test(accountId) || typeof p.conversationId !== 'string' || !UUID.test(p.conversationId) || !isChatDeleteAction(p.action)
    || typeof p.cutoff !== 'string' || !/^\d{1,19}$/.test(p.cutoff) || !isTime(p.requestedAt) || (p.step === 'tidy' && !isTime(p.until)))
    throw new Error('Invalid chat delete job');
  return { accountId, conversationId: p.conversationId, action: p.action, cutoff: p.cutoff, requestedAt: p.requestedAt,
    requestedBy: typeof p.requestedBy === 'string' && UUID.test(p.requestedBy) ? p.requestedBy : null,
    ...(p.step === 'more' || p.step === 'tidy' ? { step: p.step } : {}), ...(p.step === 'tidy' ? { until: p.until as string } : {}) };
}

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>, timeoutMs?: number): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma(), { timeoutMs });

/** SQL: message m is still going out, so its outcome is not known yet. */
const GOING_OUT = Prisma.sql`(COALESCE(m.status,'')='sending' AND m.created_at > now() - make_interval(mins => ${SENDING_WAIT_MINUTES}::int))`;
/** SQL: message m is one this request removes now. */
const doomed = (r: Request) => Prisma.sql`(m.conversation_id=${r.conversationId}::uuid AND m.arrival_sequence<=${r.cutoff}::bigint AND NOT ${GOING_OUT})`;

export type ChatDeleteResult = 'cleared' | 'deleted' | 'kept_new_messages' | 'continued' | 'gone';

export async function runChatDelete(accountId: string, payload: Record<string, unknown>, jobId: string, assertLease: () => void = () => {},
  options: { budgetMs?: number; lastAttempt?: boolean } = {}): Promise<ChatDeleteResult> {
  const r = parseRequest(accountId, payload);
  try {
    return await run(r, jobId, assertLease, options.budgetMs ?? BUDGET_MS);
  } catch (error) {
    if (options.lastAttempt && r.step !== 'tidy') await reportFailure(r, jobId).catch((e) => console.error('[chat-delete] failure notice not written', { jobId, category: e instanceof Error ? e.name : 'Error' }));
    throw error;
  }
}

async function run(r: Request, jobId: string, assertLease: () => void, budgetMs: number): Promise<ChatDeleteResult> {
  const { accountId } = r;
  if (r.step === 'tidy') {
    const ready = await prepare(r);
    return worker(accountId, (tx) => finish(tx, r, jobId, ready), 120_000);
  }
  const deadline = Date.now() + budgetMs;
  const chat = await worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ channel: string | null }[]>`SELECT channel FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${r.conversationId}::uuid`;
    if (!row) return null;
    await stopRunning(tx, r);
    // A reply waiting for its time must not go out into a chat that is being deleted.
    if (r.action === 'delete') await tx.$executeRaw`DELETE FROM scheduled_replies WHERE account_id=${accountId}::uuid
      AND conversation_id=${r.conversationId}::uuid AND status IN ('pending','paused') AND created_at<=${r.requestedAt}::timestamptz`;
    return row;
  });
  if (!chat) return 'gone';
  if (!r.step) {
    const ready = await prepare(r);
    assertLease();
    await worker(accountId, async (tx) => {
      const left = await lockChat(tx, r);
      if (!left) return;
      await removeCopies(tx, r, left, jobId, ready);
      await resetPreview(tx, r, left);
      await removeRealtimeCopies(tx, r, left);
      await announceChat(tx, r);
    }, 120_000);
  }

  let cards: CardFiles | null = null;
  for (;;) {
    assertLease();
    if (Date.now() >= deadline) {
      await worker(accountId, (tx) => queue(tx, { ...r, step: 'more' }, 0, `chat-delete:${jobId}:next`));
      return 'continued';
    }
    const messages = await worker(accountId, (tx) => tx.$queryRaw<DoomedMessage[]>`
      SELECT m.id::text AS id, m.message_id, m.media_url, m.created_at, m.sender_type,
        CASE WHEN strpos(m.interactive_payload::text,'/api/media/object?')>0 THEN m.interactive_payload::text END AS payload_with_media
      FROM messages m WHERE m.account_id=${accountId}::uuid AND ${doomed(r)} ORDER BY m.created_at, m.id LIMIT ${BATCH}`);
    if (!messages.length) break;
    cards = await removeFiles(r, messages, cards, assertLease);
    assertLease();
    await removeMessages(r, messages, chat.channel === 'instagram');
  }

  const [waiting] = await worker(accountId, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM messages m
    WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${r.conversationId}::uuid AND m.arrival_sequence<=${r.cutoff}::bigint`);
  if (waiting.n > 0) {
    await worker(accountId, (tx) => queue(tx, { ...r, step: 'more' }, SENDING_RECHECK_SECONDS, `chat-delete:${jobId}:next`));
    return 'continued';
  }

  const ready = await prepare(r);
  assertLease();
  return worker(accountId, (tx) => finish(tx, r, jobId, ready), 120_000);
}

/** The job gives up: an audit row and a notice to the member who asked, each once per request. Codes and ids only. */
async function reportFailure(r: Request, jobId: string): Promise<void> {
  const { accountId, conversationId } = r;
  const t = getT('Inbox.chatDelete');
  await worker(accountId, async (tx) => {
    const action = `inbox.chat_${r.action}_failed`;
    const written = await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      SELECT ${accountId}::uuid,${r.requestedBy}::uuid,${action},${conversationId}::text,${JSON.stringify({ requested_at: r.requestedAt })}::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE account_id=${accountId}::uuid AND resource_id=${conversationId}::text
        AND action=${action} AND metadata->>'requested_at'=${r.requestedAt})`;
    if (!written || !r.requestedBy) return;
    const [chat] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
    // The type a later clear or delete of this chat removes, so the notice goes once it worked.
    await createNotification(tx, {
      accountId, userIds: [r.requestedBy], event: 'automation_notice', title: t(`${r.action}FailedTitle`), body: t('failedBody'),
      link: chat ? `/inbox?c=${chat.id}` : null, conversationId: chat?.id ?? null, dedupeKey: `chat-delete-failed:${jobId}`,
    });
  });
}

interface DoomedMessage { id: string; message_id: string | null; media_url: string | null; created_at: Date; sender_type: string; payload_with_media: string | null }

/** Files named inside card and button messages that stay, read once per pass, and since when newer messages must be looked at. */
interface CardFiles { names: Set<string>; since: Date }

/** A stored file's name as cardFileNames() reads it: up to the first character that ends an address inside JSON. */
const cardName = (key: string) => key.split(/["\\\s&]/, 1)[0];

/** The workspace's files named in card and button messages, without the messages `removed` covers; all, or only those since a moment. */
async function cardFileNames(tx: TenantTransaction, accountId: string, removed: Prisma.Sql, since: Date | null): Promise<Set<string>> {
  // An address holds the key encoded (account-<id>%2F...), a stored config may hold it plain.
  const rows = await tx.$queryRaw<{ name: string }[]>`SELECT DISTINCT f.name[1] AS name FROM messages m
    CROSS JOIN LATERAL regexp_matches(m.interactive_payload::text, ${`(account-${accountId}(?:/|%2F)[^"\\\\\\s&]+)`}, 'g') AS f(name)
    WHERE m.account_id=${accountId}::uuid AND m.interactive_payload IS NOT NULL ${since ? Prisma.sql`AND m.created_at>=${since}` : Prisma.empty}
      AND strpos(m.interactive_payload::text, ${`account-${accountId}`})>0 AND NOT ${removed}`;
  return new Set(rows.map(({ name }) => cardName(new URLSearchParams(`key=${name}`).get('key') ?? name)));
}

/**
 * SQL: message m goes with this request or with another one of the workspace that is waiting or running, so its use of a
 * file is no reason to keep it: two chats cleared together would otherwise each leave a shared file to the other.
 */
async function removedByRequests(tx: TenantTransaction, r: Request): Promise<Prisma.Sql> {
  const others = await tx.$queryRaw<{ chat: string; cutoff: string }[]>`SELECT payload->>'conversationId' AS chat, payload->>'cutoff' AS cutoff FROM jobs
    WHERE tenant_id=${r.accountId}::uuid AND type=${CHAT_DELETE_JOB} AND status IN ('pending','running') AND COALESCE(payload->>'step','')<>'tidy'`;
  const all = [{ chat: r.conversationId, cutoff: r.cutoff }, ...others.filter((o) => UUID.test(o.chat ?? '') && /^\d{1,19}$/.test(o.cutoff ?? ''))];
  return Prisma.sql`(EXISTS (SELECT 1 FROM unnest(${all.map((o) => o.chat)}::uuid[], ${all.map((o) => o.cutoff)}::bigint[]) AS q(chat,cutoff)
    WHERE q.chat=m.conversation_id AND m.arrival_sequence<=q.cutoff) AND NOT ${GOING_OUT})`;
}

/**
 * Deletes the batch's stored files, except one that anything else still uses: asked for each file just before it goes. A
 * customer's file that stays (a forwarded copy has it) keeps their contact's id, so erasing them (contact-erasure.ts) and
 * the hourly sweep (message-revoke.ts) still find it.
 */
async function removeFiles(r: Request, messages: DoomedMessage[], cards: CardFiles | null, assertLease: () => void): Promise<CardFiles | null> {
  const { accountId } = r;
  const urls = messages.flatMap((m) => [...(m.media_url ? [m.media_url] : []), ...(m.payload_with_media?.match(/\/api\/media\/object\?[^"\\\s]+/g) ?? [])]);
  const own = new Map<string, Set<string>>();
  for (const url of urls) {
    const ref = parseMediaUrl(url);
    if (!ref || ref.bucket !== MEDIA_BUCKET || !ref.key.startsWith(`account-${accountId}/`)) continue;
    own.set(ref.key, (own.get(ref.key) ?? new Set([mediaObjectUrl(MEDIA_BUCKET, ref.key)])).add(url));
  }
  // Files customers sent are never in a card or button message.
  const inCards = (key: string) => !key.startsWith(`account-${accountId}/inbound/`);
  if (!cards && [...own.keys()].some(inCards)) {
    // A margin for messages being stored while this reads.
    const since = new Date(Date.now() - 5 * 60_000);
    cards = { since, names: await worker(accountId, async (tx) => cardFileNames(tx, accountId, await removedByRequests(tx, r), null), 120_000) };
  }
  const inUse = (key: string) => worker(accountId, async (tx) => {
    if (cards && inCards(key) && cards.names.has(cardName(key))) return true;
    const removed = await removedByRequests(tx, r);
    const [row] = await tx.$queryRaw<{ used: boolean }[]>`SELECT EXISTS (SELECT 1 FROM media_objects WHERE account_id=${accountId}::uuid
        AND bucket=${MEDIA_BUCKET} AND object_key=${key} AND (in_library OR retain_until > now()
          -- Uploaded through the public API: kept until DELETE /api/v1/media, like a library file.
          OR (original_name IS NOT NULL AND starts_with(object_key, ${`account-${accountId}/${API_MEDIA_SUBFOLDER}/`}))))
      OR EXISTS (SELECT 1 FROM unnest(${[...own.get(key)!]}::text[]) AS u(url) JOIN messages m ON m.account_id=${accountId}::uuid
        AND m.media_url LIKE '/api/media/object?%' AND md5(m.media_url)=md5(u.url) AND m.media_url=u.url WHERE NOT ${removed}) AS used`;
    if (row.used) return true;
    if (cards && inCards(key) && (await cardFileNames(tx, accountId, removed, cards.since)).has(cardName(key))) return true;
    // Templates, flows, automations, quick replies, products, forms, campaigns, sequences, website chat, AI agents.
    return (await findMediaReferences(tx, accountId, MEDIA_BUCKET, key, new Date(), false)).length > 0;
  }, 60_000);
  const sent = new Set(messages.flatMap((m) => (m.sender_type === 'customer' && m.media_url ? [m.media_url] : [])));
  const stored = storageConfigured();
  for (const [key, links] of own) {
    assertLease();
    if (await inUse(key)) {
      if ([...links].some((url) => sent.has(url))) await worker(accountId, (tx) => tx.$executeRaw`UPDATE media_objects o SET contact_id=c.contact_id
        FROM conversations c WHERE o.account_id=${accountId}::uuid AND o.bucket=${MEDIA_BUCKET} AND o.object_key=${key} AND o.contact_id IS NULL
          AND c.account_id=o.account_id AND c.id=${r.conversationId}::uuid`);
      continue;
    }
    if (stored) await removeMedia({ accountId, role: 'owner' }, MEDIA_BUCKET, key, true);
    else await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM media_objects
      WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_BUCKET} AND object_key=${key}`);
  }
  return cards;
}

/**
 * Needs review finds the customer of some unclear sends through the message or the chat their key names. Before those go,
 * the chat and the contact are noted on the intent itself (ids only).
 */
async function noteCustomerOnIntents(tx: TenantTransaction, r: Request): Promise<void> {
  const { accountId, conversationId } = r;
  await tx.$executeRaw`UPDATE outbound_intents i SET conversation_id=c.id, contact_id=c.contact_id
    FROM (SELECT o.id, substr(o.idempotency_key,38) AS k FROM outbound_intents o WHERE o.account_id=${accountId}::uuid
      AND o.status IN ('unknown','dispatching') AND left(o.idempotency_key,37)=${`${accountId}:`}) x, conversations c
    WHERE i.id=x.id AND i.account_id=${accountId}::uuid AND c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid
      AND CASE split_part(x.k,':',1)
        WHEN 'inbox-template' THEN split_part(x.k,':',2)=${conversationId}
        WHEN 'inbox' THEN split_part(x.k,':',2)=${conversationId}
        WHEN 'scheduled-reply' THEN EXISTS (SELECT 1 FROM scheduled_replies s WHERE s.account_id=${accountId}::uuid AND s.conversation_id=c.id AND s.id::text=split_part(x.k,':',2))
        WHEN 'crm' THEN split_part(x.k,':',4) IN ('chat_log','ai_summary') AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid
          AND m.conversation_id=c.id AND m.id::text=split_part(x.k,':',3))
        WHEN 'wait-reply' THEN EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.conversation_id=c.id AND m.id::text=split_part(x.k,':',2))
        WHEN 'ai-reply' THEN EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.conversation_id=c.id AND m.message_id=substr(x.k,10))
        WHEN 'ai-handoff' THEN EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.conversation_id=c.id AND m.message_id=substr(x.k,12))
        ELSE false END`;
}

async function removeMessages(r: Request, messages: DoomedMessage[], instagram: boolean): Promise<void> {
  const { accountId } = r;
  const ids = messages.map((m) => m.id);
  const providerIds = messages.flatMap((m) => (m.message_id ? [m.message_id] : []));
  const times = messages.map((m) => m.created_at.getTime());
  const oldest = new Date(Math.min(...times) - 86_400_000);
  // Older than every delivery still kept: nothing to look for (the look reads each delivery's body).
  const receipts = instagram && providerIds.length > 0 && Math.max(...times) > Date.now() - (RECEIPT_DAYS + 1) * 86_400_000;
  const waiting = await recordWaitingStops(accountId, Prisma.sql`j.dedupe_key=ANY(${ids.map((id) => `inbound:${id}`)}::text[])`);
  await worker(accountId, async (tx) => {
    await noteCustomerOnIntents(tx, r);
    // What the message would still start: its job holds the text too. One that runs right now is left to the last look.
    await tx.$executeRaw`DELETE FROM jobs WHERE tenant_id=${accountId}::uuid AND type='inbound.actions' AND status<>'running' AND ${lookedAt(waiting)} AND dedupe_key=ANY(${ids.map((id) => `inbound:${id}`)}::text[])`;
    // The messages before the contact, which the insert below locks: a START of this chat takes them in that order (recordStart).
    await tx.$queryRaw`SELECT 1 FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${r.conversationId}::uuid AND id=ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    // When a customer who is opted out sent their STOP goes with its message (contacts/consent-order.ts), so the consent history keeps it:
    // a START they sent before it may still be waiting in another chat, or arrive late. The history then shows the opt-out twice: this
    // row (source system, when the STOP was sent) and its own (keyword, when it was recorded); one more for each further batch with a STOP.
    await tx.$executeRaw`INSERT INTO contact_consent_events(account_id, contact_id, channel, kind, state, source, created_at)
      SELECT c.account_id, c.contact_id, c.channel, 'marketing', 'opted_out', 'system', max((s.context->>'at')::timestamptz)
      FROM inbound_action_steps s JOIN conversations c ON c.account_id=s.account_id AND c.id=${r.conversationId}::uuid
        JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
          AND CASE c.channel WHEN 'instagram' THEN ct.instagram_opted_out_at WHEN 'messenger' THEN ct.messenger_opted_out_at ELSE ct.opted_out_at END IS NOT NULL
      WHERE s.account_id=${accountId}::uuid AND s.stage='consent_opt_out' AND s.message_id=ANY(${ids}::uuid[])
      GROUP BY c.account_id, c.contact_id, c.channel`;
    await removeCountedMessages(tx, accountId, r.conversationId, ids);
    // The realtime events this transaction wrote hold each row once more; the last step tells the browsers once.
    await tx.$executeRaw`DELETE FROM outbox_events WHERE account_id=${accountId}::uuid AND created_at=now()
      AND event_type IN ('messages.DELETE','message_reactions.DELETE') AND payload->'old'->>'conversation_id'=${r.conversationId}`;
    // Raw Instagram deliveries keep the text for days after they were processed; the row stays, so a repeat is still known.
    if (receipts) await tx.$executeRaw`UPDATE webhook_receipts SET payload='{}'::jsonb
      WHERE provider=${INSTAGRAM_WEBHOOK_PROVIDER} AND status='processed' AND created_at > now() - make_interval(days => ${RECEIPT_DAYS}::int)
        AND created_at >= ${oldest} AND EXISTS (SELECT 1 FROM jsonb_path_query(payload,'$.**.mid') AS x WHERE x #>> '{}' = ANY(${providerIds}::text[]))`;
  }, 60_000);
}

/** What the transaction after it needs: failed webhook bodies of the chat, and the jobs looked at for a STOP. */
interface Ready { failedPayloads: string[]; waiting: string[] }

async function prepare(r: Request): Promise<Ready> {
  const failedPayloads = await expirePreparedFiles(r);
  // Right before the jobs go. A message newer than the cut-off keeps its job.
  const waiting = await recordWaitingStops(r.accountId, Prisma.sql`j.payload->>'conversationId'=${r.conversationId}
    AND (m.arrival_sequence IS NULL OR m.arrival_sequence<=${r.cutoff}::bigint)`);
  return { failedPayloads, waiting };
}

/** Prepared files that can quote the chat expire: its own exports and the workspace's message log exports. Returns the failed webhook bodies to remove. */
async function expirePreparedFiles(r: Request): Promise<string[]> {
  if (await removeChatExportsOfDeletedChats(r.accountId, r.conversationId, r.until)) console.error('[chat-delete] chat export files left for the sweep');
  await expireMessageLogExports(r.accountId, r.until);
  return failedWebhookPayloads(r);
}

/** Failed webhook bodies are encrypted: the ones naming this chat are found by reading them. Ids only leave here. */
async function failedWebhookPayloads(r: Request): Promise<string[]> {
  const rows = await worker(r.accountId, (tx) => tx.$queryRaw<{ id: string; payload_encrypted: string }[]>`
    SELECT id::text AS id, payload_encrypted FROM webhook_failed_payloads WHERE account_id=${r.accountId}::uuid AND ${inTime(r)}`);
  return rows.filter((row) => {
    try { return decrypt(row.payload_encrypted).includes(r.conversationId); } catch { return false; }
  }).map((row) => row.id);
}

/**
 * What stays of the chat: the messages newer than the cut-off. `oldest` and `asked` (the texts, spaces collapsed) are the
 * customer's only: an answer to a removed message can be stored after the cut-off.
 */
interface Left { reopened: number; oldest: Date | null; asked: string[]; ids: string[]; providerIds: string[]; newest: { preview: string; at: Date } | null }

/** Locks the chat, so no message arrives meanwhile, and reads what stays of it. Null when the chat is gone. */
async function lockChat(tx: TenantTransaction, r: Request): Promise<Left | null> {
  const [row] = await tx.$queryRaw<{ reopened: number }[]>`SELECT COALESCE(reopened_count,0)::int AS reopened FROM conversations
    WHERE account_id=${r.accountId}::uuid AND id=${r.conversationId}::uuid FOR UPDATE`;
  if (!row) return null;
  const kept = await tx.$queryRaw<{ id: string; message_id: string | null; at: Date; preview: string; customer: boolean; story: boolean; content: string }[]>`SELECT id::text AS id, message_id, created_at AS at,
      sender_type='customer' AS customer, content_type='story_reply' AS story, concat_ws(' ', content_text, (SELECT t.text FROM message_transcripts t
        WHERE t.account_id=messages.account_id AND t.message_id=messages.id)) AS content,
      CASE WHEN hidden_at IS NOT NULL THEN ${HIDDEN_PREVIEW} ELSE COALESCE(NULLIF(content_text,''),'[' || content_type || ']') END AS preview
    FROM messages WHERE account_id=${r.accountId}::uuid AND conversation_id=${r.conversationId}::uuid AND arrival_sequence>${r.cutoff}::bigint
    ORDER BY created_at DESC, arrival_sequence DESC`;
  const customer = kept.filter((m) => m.customer);
  return { reopened: row.reopened, oldest: customer.at(-1)?.at ?? null,
    asked: customer.map((m) => `${m.story ? STORY_REPLY_PREFIX : ''}${m.content}`.replace(/\s+/g, ' ')), ids: kept.map((m) => m.id), providerIds: kept.flatMap((m) => (m.message_id ? [m.message_id] : [])),
    newest: kept[0] ? { preview: kept[0].preview, at: kept[0].at } : null };
}

/** SQL: `value` names no message that stays. */
const notKept = (value: Prisma.Sql, kept: string[]) => Prisma.sql`COALESCE(${value},'')<>ALL(${kept}::text[])`;

/** SQL: not written after the late look's limit (always true for the job itself). */
const inTime = (r: Request, column = Prisma.sql`created_at`) => Prisma.sql`COALESCE(${column} < ${r.until ?? null}::timestamptz, true)`;

/** SQL: also written before the customer's first message that stays, which arrived after the request whatever its own time says. */
const beforeKept = (r: Request, left: Left, column: Prisma.Sql) => Prisma.sql`(${inTime(r, column)}
  AND (${left.oldest}::timestamptz IS NULL OR ${column} < GREATEST(${left.oldest}::timestamptz, ${r.requestedAt}::timestamptz)))`;

/** The copies of the text in other tables, except realtime events. */
async function removeCopies(tx: TenantTransaction, r: Request, left: Left, jobId: string, ready: Ready): Promise<void> {
  const { accountId, conversationId } = r;
  const chat = Prisma.sql`account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid`;
  await noteCustomerOnIntents(tx, r);
  await removeContactCopies(tx, r);

  // What the AI kept.
  await tx.$executeRaw`DELETE FROM ai_suggestions WHERE ${chat} AND ${inTime(r)}`;
  await tx.$executeRaw`DELETE FROM ai_assessments WHERE ${chat} AND ${inTime(r)}`;
  // A question stays only when a customer message that stays holds its words (recordUnanswered collapses the spaces).
  await tx.$executeRaw`DELETE FROM ai_unanswered_questions WHERE ${chat} AND ${inTime(r, Prisma.sql`last_asked_at`)}
    AND NOT EXISTS (SELECT 1 FROM unnest(${left.asked}::text[]) AS k(text) WHERE strpos(k.text,question)>0)`;
  await tx.$executeRaw`DELETE FROM ai_reply_events WHERE ${chat} AND ${notKept(Prisma.sql`inbound_message_id`, left.providerIds)}`;
  await tx.$executeRaw`DELETE FROM conversation_notes WHERE ${chat} AND ${inTime(r)} AND id=ANY(${
    Array.from({ length: left.reopened + 1 }, (_, cycle) => summaryNoteId(accountId, conversationId, cycle))}::uuid[])`;
  // Scheduled replies that are over hold their text; one still waiting, or paused (A04), stays with a cleared chat.
  await tx.$executeRaw`DELETE FROM scheduled_replies WHERE ${chat} AND created_at<=${r.requestedAt}::timestamptz AND status NOT IN ('pending','paused','sending')`;

  // Flow answers and automation contexts. A failed run cannot be replayed without its answers.
  await removeStepResults(tx, r);
  await tx.$executeRaw`UPDATE flow_runs SET vars='{}'::jsonb, end_reason=CASE WHEN status='failed' THEN ${ENDED_REASON[r.action]} ELSE end_reason END
    WHERE ${chat} AND status<>'active' AND started_at<=${r.requestedAt}::timestamptz`;
  await tx.$executeRaw`UPDATE automation_pending_executions SET context='{}'::jsonb WHERE account_id=${accountId}::uuid
    AND context->>'conversation_id'=${conversationId} AND ${inTime(r)} AND status NOT IN ('pending','running','awaiting_reply')`;

  // Alerts: an automation's notice can quote the customer. A deleted chat's alerts all go; so do their queued copies.
  const alerts = Prisma.sql`SELECT id FROM notifications WHERE ${chat} AND ${beforeKept(r, left, Prisma.sql`created_at`)} ${r.action === 'clear' || left.newest ? Prisma.sql`AND type='automation_notice'` : Prisma.empty}`;
  await tx.$executeRaw`DELETE FROM notification_email_queue WHERE account_id=${accountId}::uuid AND notification_id IN (${alerts})`;
  await tx.$executeRaw`DELETE FROM notification_push_queue WHERE account_id=${accountId}::uuid AND notification_id IN (${alerts})`;
  await tx.$executeRaw`DELETE FROM notifications WHERE account_id=${accountId}::uuid AND id IN (${alerts})`;
  await removeJobCopies(tx, r, left, jobId, ready.waiting);
  if (ready.failedPayloads.length) await tx.$executeRaw`DELETE FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid AND id=ANY(${ready.failedPayloads}::uuid[])`;
}

/**
 * The contact's copy of what the customer first wrote (S7c) goes unless a message that stays, in this or another chat of
 * theirs, has the same words; so do its realtime copies. And a member's opt-out the customer wrote after is no longer one that
 * an opt-in for many contacts may clear (S7a, bulk.ts): the message that says so is about to go.
 * messages_removed_at also tells ingest.ts that they wrote before. removeCountedMessages sets it for this month's messages only,
 * so older ones leave their own time: in a past month, it counts nobody as active.
 */
async function removeContactCopies(tx: TenantTransaction, r: Request): Promise<void> {
  const going = Prisma.sql`(m.conversation_id=${r.conversationId}::uuid AND m.arrival_sequence<=${r.cutoff}::bigint)`;
  const theirs = Prisma.sql`SELECT 1 FROM conversations v JOIN messages m ON m.account_id=v.account_id AND m.conversation_id=v.id
    WHERE v.account_id=c.account_id AND v.contact_id=c.id AND m.sender_type='customer'`;
  const spoken = Prisma.sql`(c.first_message_text IS NOT NULL AND NOT EXISTS (${theirs} AND NOT ${going}
    AND left(m.content_text,${FIRST_MESSAGE_CHARS}::int)=c.first_message_text))`;
  const wrote = Prisma.sql`(c.messages_removed_at IS NULL AND EXISTS (${theirs} AND ${going}))`;
  const last = Prisma.sql`(SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.sender_type='customer' AND ${going})`;
  const answered = Prisma.sql`(c.opt_out_by_member_at IS NOT NULL AND EXISTS (${theirs} AND ${going} AND m.created_at>=date_trunc('second',c.opted_out_at)))`;
  const [contact] = await tx.$queryRaw<{ id: string }[]>`UPDATE contacts c SET
      first_message_text=CASE WHEN ${spoken} THEN NULL ELSE c.first_message_text END,
      opt_out_by_member_at=CASE WHEN ${answered} THEN NULL ELSE c.opt_out_by_member_at END,
      messages_removed_at=CASE WHEN ${wrote} THEN ${last} ELSE c.messages_removed_at END
    WHERE c.account_id=${r.accountId}::uuid AND c.id=(SELECT contact_id FROM conversations WHERE account_id=${r.accountId}::uuid AND id=${r.conversationId}::uuid)
      AND (${spoken} OR ${answered} OR ${wrote}) RETURNING CASE WHEN c.first_message_text IS NULL THEN c.id::text END AS id`;
  if (contact?.id) await tx.$executeRaw`UPDATE outbox_events SET payload=payload #- '{new,first_message_text}' #- '{old,first_message_text}'
    WHERE account_id=${r.accountId}::uuid AND split_part(event_type,'.',1)='contacts'
      AND COALESCE(payload->'old'->>'id',payload->'new'->>'id')=${contact.id}`;
}

/**
 * What the chat's flow, AI and rule steps sent, extracted or got from an API, kept in outbound_intents so a repeated step
 * reuses it. Only those values go; the row, its key and its state stay, so nothing is sent or asked twice.
 */
async function removeStepResults(tx: TenantTransaction, r: Request): Promise<void> {
  const { accountId, conversationId } = r;
  const goals = `${accountId}:ai-goal-extract:conv:${conversationId}:`;
  // A rule's log names only its contact: it is this chat's when the rule waited here, or when the contact has no other chat.
  await tx.$executeRaw`WITH runs AS MATERIALIZED (SELECT id::text AS id FROM flow_runs
      WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND status<>'active' AND started_at<=${r.requestedAt}::timestamptz),
    logs AS MATERIALIZED (SELECT l.id::text AS id FROM automation_pending_executions p JOIN automation_logs l ON l.account_id=p.account_id AND l.id=p.log_id
        WHERE p.account_id=${accountId}::uuid AND p.context->>'conversation_id'=${conversationId} AND l.created_at<=${r.requestedAt}::timestamptz
      UNION SELECT l.id::text FROM automation_logs l JOIN conversations c ON c.account_id=l.account_id AND c.contact_id=l.contact_id
        WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND l.created_at<=${r.requestedAt}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM conversations o WHERE o.account_id=c.account_id AND o.contact_id=c.contact_id AND o.id<>c.id))
    UPDATE outbound_intents i SET result=i.result - ARRAY['text','mapped','values'] WHERE i.account_id=${accountId}::uuid
      AND jsonb_typeof(i.result)='object' AND i.result ?| ARRAY['text','mapped','values'] AND (
        (split_part(i.idempotency_key,':',2)=ANY(${RUN_RESULTS}::text[]) AND split_part(i.idempotency_key,':',3) IN (SELECT id FROM runs))
        OR left(i.idempotency_key,${goals.length}::int)=${goals}
        OR (split_part(i.idempotency_key,':',2)='auto-webhook' AND split_part(i.idempotency_key,':',3) IN (SELECT id FROM logs)))`;
}

/** SQL: not a job that a STOP may still wait in (recordWaitingStops looks at each one first). */
const lookedAt = (waiting: string[]) => Prisma.sql`(type<>'inbound.actions' OR status='done' OR id=ANY(${waiting}::uuid[]))`;

/** Jobs that hold the text or would still answer a removed message. A webhook names its message by Meta's id, on the website chat by ours. */
async function removeJobCopies(tx: TenantTransaction, r: Request, left: Pick<Left, 'ids' | 'providerIds'>, jobId: string, waiting: string[]): Promise<void> {
  await tx.$executeRaw`DELETE FROM jobs WHERE tenant_id=${r.accountId}::uuid AND status<>'running' AND id<>${jobId}::uuid AND ${lookedAt(waiting)} AND (
    (type IN ('inbound.actions','ai.auto_reply_burst','ai.auto_reply_retry','ai.voice_followup','inbox.wait_reply') AND payload->>'conversationId'=${r.conversationId}
      AND ${notKept(Prisma.sql`payload->>'messageId'`, left.ids)})
    OR (type='webhook.delivery' AND strpos(COALESCE(payload->>'payload',''),${r.conversationId})>0 AND (
      (payload->>'event'='flow.completed' AND created_at<=${r.requestedAt}::timestamptz)
      OR (payload->>'event'='message.received' AND NOT EXISTS (SELECT 1 FROM unnest(${[...left.providerIds, ...left.ids]}::text[]) AS k(id) WHERE strpos(jobs.payload->>'payload',k.id)>0)))))`;
}

/** The chat list's line, hand-over note and unread count, as what stays of the chat makes them. */
async function resetPreview(tx: TenantTransaction, r: Request, left: Left): Promise<void> {
  await tx.$executeRaw`UPDATE conversations SET last_message_text=${left.newest?.preview ?? null}, last_message_at=COALESCE(${left.newest?.at ?? null}::timestamptz,last_message_at),
    ai_handoff_summary=CASE WHEN ${inTime(r, Prisma.sql`ai_handoff_at`)} THEN NULL ELSE ai_handoff_summary END, updated_at=now(),
    unread_count=LEAST(COALESCE(unread_count,0),(SELECT count(*)::int FROM messages WHERE account_id=${r.accountId}::uuid AND conversation_id=${r.conversationId}::uuid
      AND sender_type='customer' AND arrival_sequence>${r.cutoff}::bigint))
    WHERE account_id=${r.accountId}::uuid AND id=${r.conversationId}::uuid`;
}

/**
 * The realtime copies of the removed rows, including the events this transaction just wrote. The late look leaves the two
 * events that told the browsers (they hold ids only).
 */
async function removeRealtimeCopies(tx: TenantTransaction, r: Request, left: Pick<Left, 'ids'>, deleted = false): Promise<void> {
  const { accountId, conversationId } = r;
  const field = (name: string) => Prisma.sql`COALESCE(payload->'old'->>${name}::text,payload->'new'->>${name}::text)`;
  await tx.$executeRaw`DELETE FROM outbox_events WHERE account_id=${accountId}::uuid AND (
    (split_part(event_type,'.',1)='conversations' AND ${field('id')}=${conversationId})
    OR (${field('conversation_id')}=${conversationId} AND (${deleted}
      OR (split_part(event_type,'.',1)='notifications' AND NOT EXISTS (SELECT 1 FROM notifications n
        WHERE n.account_id=${accountId}::uuid AND n.id::text=${field('id')}))
      OR (split_part(event_type,'.',1)='messages' AND ${notKept(field('id'), left.ids)})
      OR (split_part(event_type,'.',1)='message_reactions' AND ${notKept(field('message_id'), left.ids)})
      OR (split_part(event_type,'.',1)='conversation_notes' AND NOT EXISTS (SELECT 1 FROM conversation_notes n
        WHERE n.account_id=${accountId}::uuid AND n.id::text=${field('id')})))))
    ${r.step === 'tidy' ? Prisma.sql`AND NOT (event_type='conversations.DELETE' OR (event_type='messages.DELETE' AND payload->'old'->>'id' IS NULL))` : Prisma.empty}`;
}

/** Tells the open inboxes how the chat looks now. */
async function announceChat(tx: TenantTransaction, r: Request): Promise<void> {
  await tx.$executeRaw`INSERT INTO outbox_events(account_id,event_type,payload) SELECT account_id,'conversations.UPDATE',
    jsonb_build_object('table','conversations','eventType','UPDATE','new',to_jsonb(c),'old',NULL) FROM conversations c
    WHERE c.account_id=${r.accountId}::uuid AND c.id=${r.conversationId}::uuid`;
}

/** Removes the copies again, then the chat itself. All or nothing. */
async function finish(tx: TenantTransaction, r: Request, jobId: string, ready: Ready): Promise<ChatDeleteResult> {
  const { accountId, conversationId } = r;
  const chat = Prisma.sql`account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid`;
  const left = await lockChat(tx, r);
  if (!left) {
    // Everything that hangs on the chat went with it; what a run that was under way wrote since has no such link.
    if (r.step === 'tidy') {
      await removeJobCopies(tx, r, { ids: [], providerIds: [] }, jobId, ready.waiting);
      await removeRealtimeCopies(tx, r, { ids: [] }, true);
    }
    return 'gone';
  }
  await removeCopies(tx, r, left, jobId, ready);

  // Only messages newer than the cut-off are left. With one, the chat stays: it is the new chat.
  const deleted = r.action === 'delete' && !left.newest && r.step !== 'tidy';
  if (deleted) {
    // The one link without its own rule on delete.
    await tx.$executeRaw`UPDATE deals SET conversation_id=NULL WHERE ${chat}`;
    await tx.$executeRaw`DELETE FROM notification_push_queue WHERE ${chat}`;
    // Files of messages the customer had deleted name them only by this chat (message-revoke.ts).
    await tx.$executeRaw`UPDATE media_objects o SET contact_id=c.contact_id FROM conversations c WHERE o.account_id=${accountId}::uuid
      AND o.conversation_id=${conversationId}::uuid AND o.contact_id IS NULL AND c.account_id=o.account_id AND c.id=o.conversation_id`;
    await tx.$executeRaw`DELETE FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
  } else {
    if (r.action === 'delete') {
      const before = Prisma.sql`${chat} AND created_at<=${r.requestedAt}::timestamptz`;
      await tx.$executeRaw`DELETE FROM conversation_notes WHERE ${before}`;
      await tx.$executeRaw`DELETE FROM conversation_label_links WHERE ${before}`;
      await tx.$executeRaw`DELETE FROM conversation_favourites WHERE ${before}`;
      await tx.$executeRaw`DELETE FROM conversation_reminders WHERE ${before}`;
      const since = (column: Prisma.Sql) => Prisma.sql`CASE WHEN ${column}>${r.requestedAt}::timestamptz THEN ${column} END`;
      await tx.$executeRaw`UPDATE conversation_member_state SET muted_at=${since(Prisma.sql`muted_at`)},
        unread_marked_at=${since(Prisma.sql`unread_marked_at`)} WHERE ${chat}`;
    }
    await resetPreview(tx, r, left);
  }
  const result: ChatDeleteResult = deleted ? 'deleted' : r.action === 'delete' ? 'kept_new_messages' : 'cleared';

  await removeRealtimeCopies(tx, r, left, deleted);
  if (deleted) await tx.$executeRaw`INSERT INTO outbox_events(account_id,event_type,payload) VALUES(${accountId}::uuid,'conversations.DELETE',
    jsonb_build_object('table','conversations','eventType','DELETE','new',NULL,'old',jsonb_build_object('id',${conversationId}::text,'account_id',${accountId}::text)))`;
  else {
    // A message event without a message id: every loaded message of the chat is stale (inbox-view.tsx).
    if (r.step !== 'tidy') await tx.$executeRaw`INSERT INTO outbox_events(account_id,event_type,payload) VALUES(${accountId}::uuid,'messages.DELETE',
      jsonb_build_object('table','messages','eventType','DELETE','new',NULL,'old',jsonb_build_object('conversation_id',${conversationId}::text,'account_id',${accountId}::text)))`;
    await announceChat(tx, r);
  }
  if (r.step === 'tidy') return result;

  const [late] = await tx.$queryRaw<{ until: string }[]>`SELECT (now() + make_interval(secs => ${TIDY_DELAY_SECONDS}::int))::text AS until`;
  await queue(tx, { ...r, step: 'tidy', until: late.until }, TIDY_DELAY_SECONDS, `chat-delete:${jobId}:tidy`);
  const metadata = { requested_at: r.requestedAt, ...(result === 'kept_new_messages' ? { kept_new_messages: true } : {}) };
  // A job repeated after this commit writes no second row.
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    SELECT ${accountId}::uuid,${r.requestedBy}::uuid,${r.action === 'clear' ? 'inbox.chat_cleared' : 'inbox.chat_deleted'},${conversationId}::text,${JSON.stringify(metadata)}::jsonb
    WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE account_id=${accountId}::uuid AND resource_id=${conversationId}::text
      AND action IN ('inbox.chat_cleared','inbox.chat_deleted') AND metadata->>'requested_at'=${r.requestedAt})`;
  return result;
}
