// v2.3-g: the AI agent's text reply in a Messenger chat: the inbox auto-reply and the flow AI step both send through here.
//
//   assertMessengerAiReady   before any model call: may anything answer this person by itself (switch, plan, STOP: messengerAutomationRefusal),
//                            and can the chat's Page send now (Page, token, block, 24-hour window; never the Human Agent tag).
//   prepareMessengerAiReply  the same with the text itself, before an outbound intent exists: a refusal is a certain "not sent".
//   sendMessengerAiReply     asks the pause, the caller's ownership (beforeSend) and STOP once more, sends, and stores the bot's row as
//                            ai_generated. With `key` in its own intent (dispatchOnce): an unclear send is kept for review and never
//                            repeated. Without it the caller is already inside one (the flow AI step, the hand-over message).
//
// Plain text only: no photos, cards, buttons or "typing...". The target always comes from the stored chat. No content or token in logs.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { persistMessenger } from '@/lib/flows/channel-send';
import { dispatchOnce, NotDispatchedError } from '@/lib/jobs/dispatch';
import { messengerAutomationRefusal } from '@/lib/messenger/automation';
import { MessengerError, type MessengerErrorCode } from '@/lib/messenger/errors';
import { checkMessengerSend, MessengerNotSentError, sendMessengerMessage, type MessengerSend } from '@/lib/messenger/sender';
import { assertBotRepliesEnabled } from '@/lib/whatsapp/bot-pause';
import type { ReplyEventReason } from './reply-event-codes';

export type MessengerAiRefusalCode = MessengerErrorCode | 'channel_off' | 'contact_opted_out';

/** Nothing may answer this person by itself. A NotDispatchedError, so an intent it ends is 'failed', not 'unknown'. */
class MessengerAiRefusedError extends NotDispatchedError {
  constructor(readonly code: 'channel_off' | 'contact_opted_out') { super(`Messenger AI: ${code}`); this.name = 'MessengerAiRefusedError'; }
}

export interface PreparedMessengerAiReply { accountId: string; conversationId: string; text: string }

/** Asked of the contact the chat is on now: an admin may have linked the person to another contact since the job was queued. */
async function assertAllowed(accountId: string, conversationId: string): Promise<void> {
  const [chat] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ contact_id: string }[]>`
    SELECT contact_id::text AS contact_id FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`, getWorkerPrisma());
  if (!chat) throw new MessengerError('not_found');
  const refusal = await messengerAutomationRefusal(accountId, chat.contact_id);
  if (refusal) throw new MessengerAiRefusedError(refusal);
}

const message = (reply: PreparedMessengerAiReply): MessengerSend =>
  ({ accountId: reply.accountId, conversationId: reply.conversationId, sender: 'automated', content: { text: reply.text } });

/** Throws with a fixed code (messengerRefusalCode) when the reply cannot go; nothing is claimed or sent. */
export async function prepareMessengerAiReply(accountId: string, conversationId: string, text: string): Promise<PreparedMessengerAiReply> {
  const reply = { accountId, conversationId, text };
  await withTenant({ accountId, role: 'owner' }, (tx) => checkMessengerSend(tx, message(reply)), getWorkerPrisma());
  await assertAllowed(accountId, conversationId);
  return reply;
}

/** Before any model call. Throws like prepareMessengerAiReply. */
export async function assertMessengerAiReady(accountId: string, conversationId: string): Promise<void> {
  await prepareMessengerAiReply(accountId, conversationId, '.');
}

/**
 * Same contract as sendInstagramAiReply: `beforeSend` may throw to stand down (its error comes back unchanged), `onSent` runs once Meta
 * accepted the message (a later throw means sent but not stored).
 */
export async function sendMessengerAiReply(prepared: PreparedMessengerAiReply, options: {
  key?: string;
  beforeSend?: () => Promise<void>;
  onSent?: () => void;
} = {}): Promise<{ whatsapp_message_id: string }> {
  const { accountId, conversationId, text } = prepared;
  let stoodDown: { error: unknown } | null = null;
  const send = async () => {
    try {
      await assertBotRepliesEnabled(accountId, conversationId);
      await options.beforeSend?.();
      await assertAllowed(accountId, conversationId);
    } catch (error) {
      stoodDown = { error };
      // Nothing has been asked of Meta: the intent is failed, not unknown.
      throw error instanceof NotDispatchedError ? error : new NotDispatchedError('The AI reply was refused before sending');
    }
    // Reads the Page, the person and the window once more, just before Meta is asked.
    const { messageId } = await sendMessengerMessage(message(prepared));
    options.onSent?.();
    await persistMessenger(accountId, conversationId, messageId, { row: { content_type: 'text', content_text: text }, preview: text }, true);
    return { whatsapp_message_id: messageId };
  };
  if (!options.key) return send();
  return dispatchOnce(accountId, options.key, send).catch((error: unknown) => { throw stoodDown ? (stoodDown as { error: unknown }).error : error; });
}

/** The fixed code of a refusal decided before sending, or null for any other error. */
export function messengerRefusalCode(error: unknown): MessengerAiRefusalCode | null {
  if (!(error instanceof MessengerError || error instanceof MessengerNotSentError || error instanceof MessengerAiRefusedError)) return null;
  // Our own database failed: an error, not a decision.
  return error.code === 'save_failed' ? null : error.code;
}

/** The text itself cannot go on Messenger (over 1,999 characters): a person answers. */
export const messengerTextRefused = (code: MessengerAiRefusalCode): boolean => code === 'text_too_long' || code === 'invalid_request';

/** The activity log's reason for a refusal that skips the reply. */
export function messengerSkipReason(code: MessengerAiRefusalCode): ReplyEventReason & ('stale' | 'channel_off' | 'number_disconnected') {
  if (code === 'channel_off' || code === 'channel_not_supported') return 'channel_off';
  if (code === 'messenger_window_closed' || code === 'contact_opted_out' || code === 'contact_blocked') return 'stale';
  // The Page or its token, or nobody to send to.
  return 'number_disconnected';
}
