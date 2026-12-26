/**
 * The holding reply (A04 237): which customer message may get one, and the job that looks again after the wait. The job itself is
 * wait-reply.ts; this half stays free of the senders. Payloads hold ids only.
 */
import { consentKeyword } from '@/lib/contacts/consent';
import { withoutRef } from '@/lib/chat-links/ref';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { isEmojiOnly, isTypedStoryReply } from '@/lib/instagram/ai-readable';
import { readInboxSettings } from './inbox-settings';
import { waitReplyEnabled } from './resolve-flags';
import { isStickerMessage } from './whatsapp-extras';
import { WAIT_REPLY_OFFLINE_MINUTES, type WaitReplySettings } from './wait-reply-contract';

export const WAIT_REPLY_JOB = 'inbox.wait_reply';
/** away_message_sends.window_key of a holding reply: this and the customer message's id. */
export const WAIT_CLAIM = 'wait:';

export interface WaitingMessage {
  content_type: string;
  content_text: string | null;
  interactive_reply_id: string | null;
  interactive_payload: unknown;
  media_type: string | null;
  deleted_by_customer_at: Date | null;
}

const WORDS_OR_MEDIA = new Set(['text', 'image', 'audio', 'video', 'document', 'location', 'share']);

/**
 * Whether a person has something to answer: not only emoji (or a sticker), a tap, a form, an order, an address, a contact card or a
 * stop or start word, nothing deleted, and no Instagram message of a kind the workspace keeps quiet. The workspace's own stop words
 * never get here: the inbound job knows them and queues nothing.
 */
export function asksForAnswer(message: WaitingMessage): boolean {
  const payload = message.interactive_payload as { ig?: { quiet?: unknown } } | null;
  if (message.deleted_by_customer_at || message.interactive_reply_id || isStickerMessage({ ...message, sender_type: 'customer' }) || payload?.ig?.quiet === true) return false;
  if (message.content_type === 'story_reply') return isTypedStoryReply(message.content_type, message.content_text);
  if (!WORDS_OR_MEDIA.has(message.content_type)) return false;
  if (message.content_type !== 'text') return true;
  const text = withoutRef(message.content_text ?? '').trim();
  return text !== '' && !isEmojiOnly(text) && !consentKeyword(text);
}

/** The text and the wait of this channel, or null while it is off (the settings are absent while the switch is). */
export function waitReplyFor(settings: Partial<WaitReplySettings>, channel: string): { text: string; minutes: number } | null {
  const on = channel === 'whatsapp' ? settings.wait_reply_whatsapp_enabled : channel === 'instagram' ? settings.wait_reply_instagram_enabled : false;
  return on && settings.wait_reply_text && settings.wait_reply_minutes ? { text: settings.wait_reply_text, minutes: settings.wait_reply_minutes } : null;
}

/** One look at the message, `minutes` after it came in and never at once: its bots' turn may still be waiting in a job. */
export async function insertWaitJob(tx: TenantTransaction, accountId: string, message: { id: string; conversationId: string; receivedAt: Date },
  minutes: number, dedupeKey: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${WAIT_REPLY_JOB},${accountId}::uuid,${JSON.stringify({ conversationId: message.conversationId, messageId: message.id })}::jsonb,${dedupeKey},
      GREATEST(${message.receivedAt}::timestamptz + make_interval(mins => ${minutes}::integer), now() + interval '1 minute'))
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** From the inbound job, once the bots and the assignment had their turn. Local and idempotent: a repeated job queues nothing more. */
export async function queueWaitReply(accountId: string, messageId: string): Promise<boolean> {
  if (!waitReplyEnabled()) return false;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const settings = await readInboxSettings(tx, accountId);
    const [message] = await tx.$queryRaw<(WaitingMessage & { created_at: Date; conversation_id: string; channel: string })[]>`
      SELECT m.content_type,m.content_text,m.interactive_reply_id,m.interactive_payload,m.media_type,m.deleted_by_customer_at,m.created_at,
        c.id::text AS conversation_id,COALESCE(c.channel,'whatsapp') AS channel
      FROM messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND m.sender_type='customer'`;
    const reply = message && waitReplyFor(settings, message.channel);
    if (!reply || !asksForAnswer(message)) return false;
    await insertWaitJob(tx, accountId, { id: messageId, conversationId: message.conversation_id, receivedAt: message.created_at },
      settings.wait_reply_sooner_when_offline ? WAIT_REPLY_OFFLINE_MINUTES : reply.minutes, `wait-reply:${messageId}`);
    return true;
  }, getWorkerPrisma());
}
