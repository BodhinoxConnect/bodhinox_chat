// Resolved chats and AI hand-over summaries as notes on the linked CRM record (v2.1-i).
//
// The job comes from the conversations_crm_chat_log trigger (ids only); its subject is the newest message of the chat when it was resolved
// or handed over. A chat note holds the lines since the last chat note of the same chat, so a reopened chat only adds what is new.
// Only the record already linked in this workspace is written to: nobody is looked up or created here. Internal notes are never read.
// A chat note's length is capped, so it may leave out old lines. crm_sync_log.through_at of a chat_log row is the time of the OLDEST line that
// note carried (written before the send, read only once the CRM took the note): Try again on an earlier failed note sends the lines before it.
// The note goes through dispatchOnce: it can never be posted twice by itself. A timeout or a 5xx leaves it 'unknown' for an admin.
// Message text and the summary never go into a log, a payload, an error or a crm_sync_log row.
import { appOrigin } from '@/lib/auth/csrf';
import { visibleMessageText } from '@/lib/ai/context-providers/conversation';
import { suspensionReason } from '@/lib/billing/suspension';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { crmWorkerTx, withCrmSession } from './connection';
import { writeCrmLog, type LogRef } from './log';
import type { TenantTransaction } from '@/lib/db/tenant';
import { conversationChannelOf } from '@/lib/inbox/inbox-scope';
import type { CrmConnectionStatus, CrmProvider } from './providers';
import { crmLogCode } from './push-contact';
import type { JobTurn } from './sync-queue';
import { CrmError, definitelyNotSent } from './types';
import type { ConversationChannel } from '@/types';

export type ChatLogKind = 'chat_log' | 'ai_summary';
export const CHAT_LOG_MAX_MESSAGES = 200;
export const CHAT_LOG_MAX_CHARS = 12_000;
const LEFT_OUT = '(earlier messages left out)';

/** dispatchOnce puts the workspace id in front. Read back by the log's retry and by the needs-review list (ref2 = the message). */
export const chatLogIntent = (connectionId: string, messageId: string, kind: ChatLogKind) => `crm:${connectionId}:${messageId}:${kind}`;

export interface ChatLogMessage {
  id?: string; sender_type: string; content_type: string | null; content_text: string | null; interactive_payload: unknown; ai_generated: boolean; created_at: Date;
}

const CHANNELS: Record<ConversationChannel, string> = { whatsapp: 'WhatsApp', instagram: 'Instagram', webchat: 'Website', messenger: 'Messenger' };
const stamp = (at: Date) => at.toISOString().slice(0, 16).replaceAll('T', ' ');
/**
 * Text as one line: a line break inside a message or the summary could otherwise start a forged 'Team:', 'AI:' or 'Open the chat:' line.
 * Every real line of a note is written here, with its fixed prefix.
 */
export const oneLine = (text: string) => text.replace(/\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g, ' ').trim();
const label = (m: ChatLogMessage) => (m.sender_type === 'customer' ? 'Customer' : m.ai_generated ? 'AI' : m.sender_type === 'bot' ? 'Bot' : 'Team');

/** The chat's address in the inbox; null when the app address is not configured. */
export function chatLink(conversationId: string): string | null {
  try {
    return `${appOrigin()}/inbox?c=${conversationId}`;
  } catch {
    return null;
  }
}

/**
 * One note for a run of messages, oldest first: a header, a line per message and the link. At most 200 messages and 12,000 characters; the
 * oldest lines go first, and the note says so. Null when no message has visible text. Labels are fixed English. `firstIndex` is the place in
 * `messages` of the oldest line kept.
 *
 * A shortened note never starts between messages of the same time (WhatsApp gives customer messages whole seconds, so ties are common): the
 * rest of that group is left out too, so "before through_at" is exactly what this note left out. Only a note whose lines all share one time
 * keeps its cut. `messages` holds one message more than the cap when there are older ones, so a tie at the cap itself is seen.
 */
export function chatTranscript(messages: ChatLogMessage[], options: { channel: string | null; chatUrl: string | null }): { text: string; firstIndex: number } | null {
  const start = Math.max(0, messages.length - CHAT_LOG_MAX_MESSAGES);
  const all = messages.flatMap((m, index) => {
    const text = index < start ? '' : oneLine(visibleMessageText(m));
    return text ? [{ index, at: m.created_at, line: `[${stamp(m.created_at)}] ${label(m)}: ${text}` }] : [];
  });
  if (!all.length) return null;
  let kept = all;
  const shortened = () => start > 0 || kept.length < all.length;
  const compose = () => {
    const header = `${CHANNELS[conversationChannelOf(options)]} chat, ${stamp(kept[0].at)} to ${stamp(kept[kept.length - 1].at)} UTC`;
    return [header, ...(shortened() ? [LEFT_OUT] : []), ...kept.map((k) => k.line),
      ...(options.chatUrl ? [`Open the chat: ${options.chatUrl}`] : [])].join('\n');
  };
  let text = compose();
  while (text.length > CHAT_LOG_MAX_CHARS && kept.length > 1) {
    kept = kept.slice(1);
    text = compose();
  }
  const first = kept[0];
  if (shortened() && messages[first.index - 1]?.created_at.getTime() === first.at.getTime()) {
    const later = kept.findIndex((k) => k.at.getTime() > first.at.getTime());
    if (later > 0) {
      kept = kept.slice(later);
      text = compose();
    }
  }
  return { text: text.length > CHAT_LOG_MAX_CHARS ? text.slice(0, CHAT_LOG_MAX_CHARS) : text, firstIndex: kept[0].index };
}

/** The text of chatTranscript alone. */
export const buildChatTranscript = (...args: Parameters<typeof chatTranscript>): string | null => chatTranscript(...args)?.text ?? null;

/** The AI hand-over summary as one note. Null when there is none. */
export function buildSummaryNote(summary: string | null, chatUrl: string | null): string | null {
  const body = oneLine(summary ?? '');
  if (!body) return null;
  const link = chatUrl ? `\nOpen the chat: ${chatUrl}` : '';
  const head = 'AI hand-over summary\n';
  return head + body.slice(0, CHAT_LOG_MAX_CHARS - head.length - link.length) + link;
}

interface Subject {
  created_at: Date; conversation_id: string; contact_id: string; channel: string | null; ai_handoff_summary: string | null;
  opted_out: boolean; own_status: string | null; covered_later: boolean;
}

/**
 * A later hand-over of this chat queued its own summary job (its subject is a newer message of the chat). The chat keeps only the
 * newest summary, so the one this job was queued for is gone and the newer job sends the newer one, once. Looked up by key (the
 * trigger's job dedupe_key, or the newer job's own crm_sync_log row once it ran or was retried), never by scanning job payloads.
 */
export async function summarySupersededTx(tx: TenantTransaction, accountId: string, connectionId: string, messageId: string): Promise<boolean> {
  // Joins, not correlated EXISTS: a correlated EXISTS may be planned as one hashed scan of the whole jobs table.
  const [row] = await tx.$queryRaw<{ superseded: boolean }[]>`WITH newer AS (
      SELECT nm.id, nm.account_id FROM messages m JOIN messages nm ON nm.account_id=m.account_id AND nm.conversation_id=m.conversation_id
        AND (nm.created_at, nm.arrival_sequence) > (m.created_at, m.arrival_sequence)
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid
    )
    SELECT EXISTS (SELECT 1 FROM newer JOIN jobs j ON j.dedupe_key='crm:' || ${connectionId} || ':ai_summary:' || newer.id::text
        WHERE j.tenant_id=newer.account_id AND j.type='crm.sync')
      OR EXISTS (SELECT 1 FROM newer JOIN crm_sync_log g ON g.connection_id=${connectionId}::uuid AND g.dedupe_key='ai_summary:' || newer.id::text
        WHERE g.account_id=newer.account_id) AS superseded`;
  return row?.superseded ?? false;
}

export async function logChatToCrm(input: {
  accountId: string; connectionId: string; provider: CrmProvider; status: CrmConnectionStatus; enabled: boolean; kind: ChatLogKind; messageId: string;
  turn: JobTurn;
}): Promise<void> {
  const { accountId, connectionId, kind, messageId } = input;
  const key = chatLogIntent(connectionId, messageId, kind);
  const dedupeKey = `${kind}:${messageId}`;

  const found = await crmWorkerTx(accountId, async (tx) => {
    // own_status: this job's own log row. It outlives the job and the outbound intent (both purged after 30 days), so a chat resolved
    // again later with no new message is not posted a second time. covered_later: a later chat note of the same chat was already
    // added. A note's lower bound is only ever a note the CRM took: 'done', or its intent 'accepted' (the worker died before writing
    // 'done'). A failed, skipped, still working or unknown one whose intent is not accepted never is, so the nearest later note the CRM
    // took started at or before this range's start and carried all of its lines, unless its cap cut the oldest. Only notes from before
    // through_at was written need this rule; for the others the messages query (hi) leaves out what they carried.
    const [subject] = await tx.$queryRaw<Subject[]>`SELECT m.created_at, c.id::text AS conversation_id, c.contact_id::text AS contact_id,
        c.channel, c.ai_handoff_summary,
        (p.opted_out_at IS NOT NULL OR p.instagram_opted_out_at IS NOT NULL OR p.messenger_opted_out_at IS NOT NULL) AS opted_out,
        (SELECT g.status FROM crm_sync_log g WHERE g.account_id=m.account_id AND g.connection_id=${connectionId}::uuid
          AND g.dedupe_key=${dedupeKey}) AS own_status,
        (${kind}='chat_log' AND EXISTS (SELECT 1 FROM crm_sync_log g JOIN messages lm ON lm.account_id=g.account_id AND lm.id=g.subject_id
          WHERE g.account_id=m.account_id AND g.connection_id=${connectionId}::uuid AND g.kind='chat_log' AND g.through_at IS NULL
            AND (g.status='done' OR EXISTS (SELECT 1 FROM outbound_intents oi WHERE oi.account_id=g.account_id AND oi.status='accepted'
              AND oi.idempotency_key=${accountId} || ':crm:' || ${connectionId} || ':' || g.subject_id::text || ':chat_log'))
            AND lm.conversation_id=m.conversation_id AND (lm.created_at, lm.arrival_sequence) > (m.created_at, m.arrival_sequence))) AS covered_later
      FROM messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      JOIN contacts p ON p.account_id=c.account_id AND p.id=c.contact_id
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid`;
    if (!subject) return null;
    const [link] = await tx.$queryRaw<{ external_object: string; external_id: string }[]>`SELECT external_object, external_id FROM crm_record_links
      WHERE account_id=${accountId}::uuid AND connection_id=${connectionId}::uuid AND contact_id=${subject.contact_id}::uuid`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`}`;
    const paused = await suspensionReason(tx, accountId);
    const superseded = kind === 'ai_summary' && await summarySupersededTx(tx, accountId, connectionId, messageId);
    let messages: ChatLogMessage[] = [];
    if (kind === 'chat_log') {
      // The bounds are compared inside SQL against the rows themselves: created_at has microseconds, a JS Date only milliseconds.
      // lo is where the previous chat note of this chat that the CRM took ended ('done', or its intent 'accepted' when the worker died
      // before writing 'done'): only the lines after it, up to the subject, are sent. A note still working (a retry pending) or unknown
      // whose intent is not accepted is never a bound: once this later note is done it covers that one (hi), so when that one is retried or
      // sent again its lines are neither lost nor repeated.
      // hi is the oldest line any later note the CRM took carried: only lines before it are sent. A shortened note never starts between
      // lines of the same time (chatTranscript), so the strict bound loses and repeats nothing; only when all of that note's lines share one
      // time are the others of that time left out rather than repeated. A note already accepted keeps its text: nothing is sent again, its row is only settled.
      // Replies that were never delivered are left out: the CRM must not show a conversation that did not happen.
      const rows = await tx.$queryRaw<ChatLogMessage[]>`WITH s AS (
          SELECT created_at, arrival_sequence, conversation_id FROM messages WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid
        ), lo AS (
          SELECT pm.created_at, pm.arrival_sequence
          FROM crm_sync_log g JOIN messages pm ON pm.account_id=g.account_id AND pm.id=g.subject_id CROSS JOIN s
          WHERE g.account_id=${accountId}::uuid AND g.connection_id=${connectionId}::uuid AND g.contact_id=${subject.contact_id}::uuid
            AND g.kind='chat_log' AND g.dedupe_key<>${dedupeKey}
            AND (g.status='done' OR EXISTS (SELECT 1 FROM outbound_intents oi WHERE oi.account_id=g.account_id AND oi.status='accepted'
              AND oi.idempotency_key=${accountId} || ':crm:' || ${connectionId} || ':' || g.subject_id::text || ':chat_log'))
            AND pm.conversation_id=s.conversation_id AND (pm.created_at, pm.arrival_sequence) < (s.created_at, s.arrival_sequence)
          ORDER BY pm.created_at DESC, pm.arrival_sequence DESC LIMIT 1
        ), hi AS (
          SELECT min(g.through_at) AS at
          FROM crm_sync_log g JOIN messages lm ON lm.account_id=g.account_id AND lm.id=g.subject_id CROSS JOIN s
          WHERE g.account_id=${accountId}::uuid AND g.connection_id=${connectionId}::uuid
            AND g.kind='chat_log' AND g.dedupe_key<>${dedupeKey} AND g.through_at IS NOT NULL
            AND (g.status='done' OR EXISTS (SELECT 1 FROM outbound_intents oi WHERE oi.account_id=g.account_id AND oi.status='accepted'
              AND oi.idempotency_key=${accountId} || ':crm:' || ${connectionId} || ':' || g.subject_id::text || ':chat_log'))
            AND lm.conversation_id=s.conversation_id AND (lm.created_at, lm.arrival_sequence) > (s.created_at, s.arrival_sequence)
        )
        SELECT m.id::text AS id, m.sender_type, m.content_type, m.content_text, m.interactive_payload, m.ai_generated, m.created_at
        FROM messages m CROSS JOIN s
        WHERE m.account_id=${accountId}::uuid AND m.conversation_id=s.conversation_id
          AND m.content_type<>'system' AND m.status<>'failed' AND m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL
          AND (m.created_at, m.arrival_sequence) <= (s.created_at, s.arrival_sequence)
          AND NOT EXISTS (SELECT 1 FROM lo WHERE (m.created_at, m.arrival_sequence) <= (lo.created_at, lo.arrival_sequence))
          AND (${intent?.status === 'accepted'}::boolean OR NOT EXISTS (SELECT 1 FROM hi WHERE hi.at IS NOT NULL AND m.created_at >= hi.at))
        ORDER BY m.created_at DESC, m.arrival_sequence DESC LIMIT ${CHAT_LOG_MAX_MESSAGES + 1}`;
      messages = rows.reverse();
    }
    return { subject, link, intent, paused, superseded, messages };
  });
  // The message or the chat is gone (erased, deleted): there is nothing to log and no contact to log it under.
  if (!found) return;
  const { subject, link, intent } = found;
  // Already added to the CRM: the job and the intent may be gone (purged after 30 days), the row stays and is left as it is.
  if (subject.own_status === 'done' && (!intent || intent.status === 'accepted')) return;
  const ref: LogRef = { accountId, connectionId, kind, dedupeKey, subjectId: messageId, contactId: subject.contact_id };
  if (input.status !== 'active') return writeCrmLog(ref, 'failed', 'reconnect_needed');
  if (found.paused) return writeCrmLog(ref, 'skipped', 'workspace_paused');
  if (!input.enabled) return writeCrmLog(ref, 'skipped', 'turned_off');
  // A contact who opted out is never sent, whatever the CRM settings say.
  if (subject.opted_out) return writeCrmLog(ref, 'skipped', 'opted_out');
  if (!link) return writeCrmLog(ref, 'skipped', 'not_linked');
  if (intent && (intent.status === 'unknown' || intent.status === 'dispatching')) {
    await writeCrmLog(ref, 'unknown', 'outcome_unknown');
    throw new UncertainDispatchError();
  }
  // A later note of this chat already holds these lines (an admin's Try again after it): sending them again would repeat them.
  if (subject.covered_later && intent?.status !== 'accepted') return writeCrmLog(ref, 'skipped', 'nothing_new');
  // A newer hand-over replaced this one's summary: its own job sends that one, once.
  if (found.superseded && intent?.status !== 'accepted') return writeCrmLog(ref, 'skipped', 'nothing_new');
  const url = chatLink(subject.conversation_id);
  const transcript = kind === 'chat_log' ? chatTranscript(found.messages, { channel: subject.channel, chatUrl: url }) : null;
  const text = transcript?.text ?? (kind === 'ai_summary' ? buildSummaryNote(subject.ai_handoff_summary, url) : null);
  if (!text) return writeCrmLog(ref, 'skipped', 'nothing_new');
  await writeCrmLog(ref, 'working');
  // The oldest line of this note, before it is sent. Copied in SQL: created_at has microseconds. An accepted note keeps what was sent.
  if (transcript && intent?.status !== 'accepted') {
    const firstId = found.messages[transcript.firstIndex].id;
    await crmWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE crm_sync_log g SET through_at=m.created_at FROM messages m
      WHERE g.account_id=${accountId}::uuid AND g.connection_id=${connectionId}::uuid AND g.dedupe_key=${dedupeKey}
        AND m.account_id=g.account_id AND m.id=${firstId}::uuid`);
  }

  try {
    const refused: { error?: CrmError } = {};
    try {
      await dispatchOnce(accountId, key, async () => {
        try {
          return await withCrmSession(accountId, connectionId, (adapter, session) =>
            adapter.addNote(session, link.external_object, link.external_id, { text, at: subject.created_at }));
        } catch (error) {
          if (!(error instanceof CrmError) || !definitelyNotSent(error)) throw error;
          refused.error = error;
          throw new NotDispatchedError(error.code);
        }
      }, { retryRejected: true });
    } catch (error) {
      throw error instanceof NotDispatchedError && refused.error ? refused.error : error;
    }
    await crmWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE crm_connections SET last_synced_at=now()
      WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`);
    // The record, not the note: the log's link opens the person.
    await writeCrmLog(ref, 'done', null, link.external_id);
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      console.warn('[crm] outcome unknown', { provider: input.provider, kind, connectionId });
      await writeCrmLog(ref, 'unknown', 'outcome_unknown');
      throw error;
    }
    if (!(error instanceof CrmError)) throw error;
    const code = crmLogCode(error);
    console.warn('[crm] not sent', { provider: input.provider, kind, connectionId, code });
    // Worth another attempt later; the last one leaves the reason in the log.
    if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && input.turn.attempts < input.turn.maxAttempts) throw error;
    await writeCrmLog(ref, 'failed', code);
  }
}
