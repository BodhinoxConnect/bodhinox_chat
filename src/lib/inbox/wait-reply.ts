/**
 * The holding reply (A04 237, INBOX_WAIT_REPLY_ENABLED): one text of the workspace's own to a WhatsApp or Instagram customer who waited
 * the set minutes inside working hours without an answer, or two minutes when nobody is online. The 'inbox.wait_reply' job of one
 * customer message (wait-reply-queue.ts).
 *  - Every rule is read under the chat's lock, and again just before the provider call (decide). Nobody gets one from a bot-owned
 *    chat, outside working hours (the away reply does that), or after any answer to the message.
 *  - Never late: a message older than the workspace's minutes and WAIT_REPLY_LATE_MINUTES more gets none (the worker was down), and
 *    none goes into a chat that somebody asked to clear or delete.
 *  - No loops: one until a person answers, and at most one per chat in 12 hours, so two bots cannot talk to each other.
 *  - At most once: the claim is a row of away_message_sends (key 'wait:<message id>', moved and deleted with the chat), written under
 *    the lock, and the send runs under the intent wait-reply:<message id>. An unclear send keeps both, waits in Settings > Needs
 *    review and is never repeated by itself. A send that surely did not leave gives its claim back.
 *  - The bot's pause does not stop it: a chat with a person is almost always paused. The WhatsApp sender's `serviceMessage` skips the
 *    opt-out and Spam checks with the pause, so they are made here: nobody who opted out gets one, whatever the opt-out's strength.
 * The text and the contact are never logged.
 */
import { checkInstagramText, loadInstagramTarget, sendInstagramText, type InstagramTarget } from '@/lib/channels/sender';
import { getEntitlements } from '@/lib/billing/entitlements';
import { isSuspended } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { limitWaitRun } from '@/lib/flows/limit-wait';
import { InstagramError } from '@/lib/instagram/errors';
import { dispatchOnce, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { manualRepliesBlockedIn } from '@/lib/platform/lifecycle';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { chatDeletePending } from './chat-delete-guard';
import { isOpen } from './hours';
import { HOLDING_MARK } from './holding-mark';
import { readInboxSettings } from './inbox-settings';
import { waitReplyEnabled } from './resolve-flags';
import { onlineMembers } from './routing';
import { WAIT_REPLY_OFFLINE_MINUTES } from './wait-reply-contract';
import { asksForAnswer, insertWaitJob, WAIT_CLAIM, waitReplyFor, type WaitingMessage } from './wait-reply-queue';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINUTE = 60_000;
const WINDOW_MS = 24 * 60 * MINUTE;
export const WAIT_REPLY_PAUSE_HOURS = 12;
/** How long after the workspace's minutes the text may still go out. */
export const WAIT_REPLY_LATE_MINUTES = 60;

export const waitReplyIntentKey = (messageId: string) => `wait-reply:${messageId}`;

export type WaitReplyStop =
  | 'switch_off' | 'gone' | 'setting_off' | 'message' | 'closed' | 'with_bot' | 'spam' | 'contact' | 'workspace' | 'plan'
  | 'window_closed' | 'too_late' | 'unavailable' | 'outside_hours' | 'answered' | 'person_answered' | 'already'
  /** Not yet: somebody is online, or the wait was made longer meanwhile. */
  | 'too_early';
/** 'handled': an earlier run sent it, or its outcome is unclear. 'not_sent': refused, nothing left. */
export type WaitReplyOutcome = WaitReplyStop | 'handled' | 'sent' | 'unclear' | 'not_sent';

/** What can still change before the full wait is over: the message is looked at once more then. */
const PASSING = new Set<WaitReplyStop>(['too_early', 'with_bot', 'outside_hours']);

interface Chat extends WaitingMessage {
  id: string; received_at: Date; now: Date; conversation_id: string; user_id: string; contact_id: string; channel: string; status: string;
  lifecycle_state: string; spam_at: Date | null; whatsapp_config_id: string | null; instagram_account_id: string | null; messenger_page_id: string | null; round_since: Date;
}
type Plan = { text: string; instagram: InstagramTarget | null };

/** The customer message and its chat, locked. The chat is the message's own, so a merge in between is followed. One clock: the database's. */
async function lockChat(tx: TenantTransaction, accountId: string, messageId: string): Promise<Chat | undefined> {
  const [chat] = await tx.$queryRaw<Chat[]>`SELECT m.id::text AS id,m.created_at AS received_at,m.content_type,m.content_text,m.interactive_reply_id,
      m.interactive_payload,m.media_type,m.deleted_by_customer_at,clock_timestamp() AS now,c.id::text AS conversation_id,c.user_id::text AS user_id,
      c.contact_id::text AS contact_id,COALESCE(c.channel,'whatsapp') AS channel,c.status,c.lifecycle_state,c.spam_at,
      c.whatsapp_config_id::text AS whatsapp_config_id,c.instagram_account_id::text AS instagram_account_id,c.messenger_page_id::text AS messenger_page_id,COALESCE(c.reopened_at,c.created_at) AS round_since
    FROM messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
    WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND m.sender_type='customer' FOR UPDATE OF c`;
  return chat;
}

/** Every rule, on the rows as they are now; the first that fails wins. The caller holds the chat's row. */
async function decide(tx: TenantTransaction, accountId: string, chat: Chat): Promise<WaitReplyStop | Plan> {
  if (!waitReplyEnabled()) return 'switch_off';
  // Clear or Delete chat was asked: its job starts a minute later, and our text would stay behind or go with the chat.
  if (await chatDeletePending(tx, accountId, [chat.conversation_id])) return 'gone';
  const settings = await readInboxSettings(tx, accountId);
  const reply = waitReplyFor(settings, chat.channel);
  if (!reply) return 'setting_off';
  if (!asksForAnswer(chat)) return 'message';
  if (chat.status === 'closed') return 'closed';
  if (chat.spam_at) return 'spam';
  if (chat.lifecycle_state !== 'requesting' && chat.lifecycle_state !== 'assigned') return 'with_bot';
  const instagram = chat.channel === 'instagram';
  const [contact] = await tx.$queryRaw<{ out: boolean }[]>`SELECT blocked_at IS NOT NULL OR (CASE WHEN ${instagram}::boolean THEN instagram_opted_out_at ELSE opted_out_at END) IS NOT NULL AS out
    FROM contacts WHERE account_id=${accountId}::uuid AND id=${chat.contact_id}::uuid`;
  if (!contact || contact.out) return 'contact';
  const age = chat.now.getTime() - chat.received_at.getTime();
  if (age >= WINDOW_MS) return 'window_closed';
  if (age > (reply.minutes + WAIT_REPLY_LATE_MINUTES) * MINUTE) return 'too_late';

  // A failed message is no answer, nor is a campaign message that kept the chat down (backlog 71); imported history is none now. A person is anybody in the team, also on the phone.
  const [facts] = await tx.$queryRaw<{ answered: boolean; person_this_round: boolean; last_wait: Date | null; person_since: boolean; flow: boolean; bot_turn: boolean }[]>`
    WITH spoken AS (SELECT s.sender_type,s.created_at FROM messages s WHERE s.account_id=${accountId}::uuid AND s.conversation_id=${chat.conversation_id}::uuid
        AND s.sender_type IN ('agent','bot') AND s.status IS DISTINCT FROM 'failed' AND s.content_type<>'system' AND s.coexistence_origin IS DISTINCT FROM 'history'
        AND s.interactive_payload->>'quiet' IS DISTINCT FROM 'true'),
      earlier AS (SELECT max(w.sent_at) AS at FROM away_message_sends w WHERE w.account_id=${accountId}::uuid AND w.conversation_id=${chat.conversation_id}::uuid
        AND w.window_key LIKE ${`${WAIT_CLAIM}%`} AND w.window_key<>${WAIT_CLAIM + chat.id})
    SELECT EXISTS(SELECT 1 FROM spoken WHERE created_at>=${chat.received_at}::timestamptz) AS answered,
      EXISTS(SELECT 1 FROM spoken WHERE sender_type='agent' AND created_at>=${chat.round_since}::timestamptz) AS person_this_round,
      (SELECT at FROM earlier) AS last_wait,
      EXISTS(SELECT 1 FROM spoken,earlier WHERE sender_type='agent' AND created_at>earlier.at) AS person_since,
      EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=${accountId}::uuid AND r.conversation_id=${chat.conversation_id}::uuid AND r.status='active' AND NOT ${limitWaitRun}) AS flow,
      EXISTS(SELECT 1 FROM jobs j WHERE j.tenant_id=${accountId}::uuid AND j.status IN ('pending','running')
        AND j.payload->>'kind' IS DISTINCT FROM 'status' AND j.type IN ('inbound.actions','ai.auto_reply_burst','ai.auto_reply_retry','ai.voice_followup') AND j.payload->>'conversationId'=${chat.conversation_id}) AS bot_turn`;
  if (facts.answered) return 'answered';
  if (facts.person_this_round && !settings.wait_reply_later_in_chat) return 'person_answered';
  if (facts.last_wait && (!facts.person_since || chat.now.getTime() - facts.last_wait.getTime() < WAIT_REPLY_PAUSE_HOURS * 60 * MINUTE)) return 'already';
  if (facts.flow || facts.bot_turn) return 'with_bot';

  // Suspended, closing and the demo workspace, then a platform admin's block on replies.
  if (await isSuspended(tx, accountId) || await manualRepliesBlockedIn(tx, accountId)) return 'workspace';
  if (instagram && (await getEntitlements(tx, accountId)).features.instagram !== true) return 'plan';
  if (!await isOpen(tx, accountId, { kind: 'conversation', conversationId: chat.conversation_id }, chat.now)) return 'outside_hours';
  if (age < reply.minutes * MINUTE && !(settings.wait_reply_sooner_when_offline && age >= WAIT_REPLY_OFFLINE_MINUTES * MINUTE
    && !(await onlineMembers(tx, accountId, chat, chat.now)).available.size)) return 'too_early';

  try {
    if (instagram) {
      const target = await loadInstagramTarget(tx, accountId, chat.conversation_id);
      checkInstagramText(target, reply.text, { sender: 'automated', now: chat.now });
      return { text: reply.text, instagram: target };
    }
    if (isNumberDisconnected(await getNumberConfig(tx, accountId, chat.whatsapp_config_id))) return 'unavailable';
    return { text: reply.text, instagram: null };
  } catch (error) {
    if (error instanceof InstagramError) return error.code === 'instagram_window_closed' ? 'window_closed' : 'unavailable';
    if (error instanceof NoNumberError) return 'unavailable';
    throw error;
  }
}

const claim = (tx: TenantTransaction, accountId: string, chat: Chat) => tx.$executeRaw`INSERT INTO away_message_sends(account_id,conversation_id,window_key)
  VALUES(${accountId}::uuid,${chat.conversation_id}::uuid,${WAIT_CLAIM + chat.id}) ON CONFLICT DO NOTHING`;

async function intentStatus(tx: TenantTransaction, accountId: string, messageId: string): Promise<string | undefined> {
  const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
    WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${waitReplyIntentKey(messageId)}`}`;
  return intent?.status;
}

/** Returns what became of it. Throws only when nothing was sent (the job retries and decides afresh). */
export async function runWaitReply(accountId: string, payload: Record<string, unknown>): Promise<WaitReplyOutcome> {
  const { messageId } = payload;
  if (typeof messageId !== 'string' || !UUID.test(messageId)) throw new Error('Invalid wait reply job contract');
  const locked = <T>(work: (tx: TenantTransaction, chat: Chat | undefined) => Promise<T>) =>
    withTenant({ accountId, role: 'owner' }, async (tx) => work(tx, await lockChat(tx, accountId, messageId)), getWorkerPrisma());

  const first = await locked(async (tx, chat): Promise<{ chat: Chat; plan: Plan } | WaitReplyOutcome> => {
    if (!chat) return 'gone';
    // An earlier run got as far as the send: its intent decides. 'failed' is certain that nothing left.
    const intent = await intentStatus(tx, accountId, messageId);
    if (intent && intent !== 'failed') return 'handled';
    const plan = await decide(tx, accountId, chat);
    if (typeof plan === 'string') {
      if (PASSING.has(plan)) await lookAgain(tx, accountId, chat);
      return plan;
    }
    await claim(tx, accountId, chat);
    return { chat, plan };
  });
  if (typeof first === 'string') return first;
  const { chat, plan } = first;

  let stopped: WaitReplyStop | null = null;
  let mayHaveLeft = false, left = false, retry = false;
  // The last check, directly before the provider call: every rule again, under the lock, with the claim still there.
  const beforeSend = async (): Promise<InstagramTarget | null> => {
    // Set again for another spelling of the number: the sender only tries one after WhatsApp refused the first.
    mayHaveLeft = false;
    const again = await locked(async (tx, now) => {
      if (!now) return 'gone' as const;
      // Merged into another chat or contact meanwhile: the job starts again with those.
      if (now.conversation_id !== chat.conversation_id || now.contact_id !== chat.contact_id) return 'moved' as const;
      const decided = await decide(tx, accountId, now);
      if (typeof decided !== 'string') await claim(tx, accountId, now);
      return decided;
    });
    if (typeof again === 'string') {
      if (again === 'moved') retry = true;
      else stopped = again;
      throw new NotDispatchedError('The holding reply is no longer due');
    }
    mayHaveLeft = true;
    return again.instagram;
  };
  const send = async (): Promise<unknown> => {
    if (plan.instagram) {
      const { persist } = await import('@/lib/flows/channel-send');
      const target = await beforeSend();
      const sent = await sendInstagramText(target as InstagramTarget, plan.text, { sender: 'automated', now: new Date() });
      left = true;
      await persist(accountId, chat.conversation_id, sent, { content_type: 'text', content_text: plan.text, interactive_payload: HOLDING_MARK }, plan.text);
      return { whatsapp_message_id: sent.messageId };
    }
    const { engineSendText } = await import('@/lib/automations/meta-send');
    return engineSendText({ accountId, userId: chat.user_id, conversationId: chat.conversation_id, contactId: chat.contact_id, text: plan.text,
      serviceMessage: true, holding: true, beforeSend: async () => { await beforeSend(); } });
  };
  try {
    // retryRejected: an intent that surely sent nothing (an earlier look stood down) may be used again.
    await dispatchOnce(accountId, waitReplyIntentKey(messageId), () => send().catch((error: unknown) => {
      // The Instagram sender's own check, before the call: nothing left.
      if (error instanceof InstagramError && !left) throw new NotDispatchedError('Instagram refused the holding reply');
      if (mayHaveLeft || refusedBeforeProvider(error)) throw error;
      retry = true;
      throw new NotDispatchedError('The holding reply could not be prepared');
    }), { retryRejected: true });
    return 'sent';
  } catch (error) {
    // Kept for review with its claim, never sent again by itself.
    if (error instanceof UncertainDispatchError) return 'unclear';
    const refused = refusedBeforeProvider(error) || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500);
    await locked(async (tx, now) => {
      if (!now) return;
      // Only while the intent still says that nothing left: another run may be sending by now, under the same claim.
      if (await intentStatus(tx, accountId, messageId) === 'failed')
        await tx.$executeRaw`DELETE FROM away_message_sends WHERE account_id=${accountId}::uuid AND conversation_id=${now.conversation_id}::uuid AND window_key=${WAIT_CLAIM + messageId}`;
      if (stopped && PASSING.has(stopped)) await lookAgain(tx, accountId, now);
    });
    if (stopped) return stopped;
    if (refused && !retry) return 'not_sent';
    throw error;
  }
}

/** One more look when the full wait is over; nothing when it already is. */
async function lookAgain(tx: TenantTransaction, accountId: string, chat: Chat): Promise<void> {
  const minutes = (await readInboxSettings(tx, accountId)).wait_reply_minutes;
  if (minutes && chat.now.getTime() - chat.received_at.getTime() < minutes * MINUTE)
    await insertWaitJob(tx, accountId, { id: chat.id, conversationId: chat.conversation_id, receivedAt: chat.received_at }, minutes, `${waitReplyIntentKey(chat.id)}:${minutes}`);
}
