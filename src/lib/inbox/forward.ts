// A01 (227): forwarding messages to other WhatsApp chats, the part both sides share. Client-safe. Every forward is one
// ordinary POST /api/whatsapp/send { conversation_id, forward_message_id }: the server reads what to send from the stored
// message (forward-source.ts), and the route's permission, rate limit, block and window rules all apply.
import type { Message } from '@/types';
import { isDeletedMessage } from './deleted-message';
import { isHiddenMessage } from './hidden-message';
import { isStickerMessage } from './whatsapp-extras';

export const MAX_FORWARD_MESSAGES = 10;
export const MAX_FORWARD_CHATS = 5;

export type ForwardRefusal = 'hidden' | 'deleted' | 'unsupported' | 'file_not_stored';

const MEDIA = new Set(['image', 'video', 'audio', 'document']);
/** What WhatsApp accepts per kind (a sticker is stored as a webp image and goes out as a sticker only). A document can be any type. */
const SENDABLE: Record<string, RegExp> = {
  image: /^image\/(jpeg|png)$/,
  video: /^video\/(mp4|3gpp)$/,
  audio: /^audio\/(aac|mp4|mpeg|amr|ogg|opus)$/,
};
/** Whether WhatsApp takes this kind of file with this type; an unknown type is left for WhatsApp to judge. */
export function sendableFile(kind: string, contentType: string | null | undefined): boolean {
  const type = contentType?.split(';')[0].trim().toLowerCase();
  return !type || !SENDABLE[kind] || SENDABLE[kind].test(type);
}

/** The object in our own storage that a message's file is, or null (a link to WhatsApp or elsewhere is not a stored file). */
export function storedObject(mediaUrl: string | null | undefined): { bucket: string; key: string } | null {
  if (!mediaUrl?.startsWith('/api/media/object?')) return null;
  const params = new URLSearchParams(mediaUrl.slice(mediaUrl.indexOf('?')));
  const bucket = params.get('bucket'), key = params.get('key');
  return bucket && key ? { bucket, key } : null;
}

type Source = Pick<Message, 'content_type'> & {
  sender_type?: string; interactive_payload?: unknown;
  content_text?: string | null; media_url?: string | null; media_type?: string | null;
  hidden_at?: string | Date | null; deleted_by_customer_at?: string | Date | null; deleted_in_phone_app_at?: string | Date | null;
};
/**
 * Why this message cannot be forwarded, or null when it can. The server decides again on every send. Contact cards never can.
 * `stickers`: a WhatsApp chat with INBOX_WHATSAPP_EXTRAS_ENABLED on (A02).
 */
export function forwardRefusal(message: Source, stickers = false): ForwardRefusal | null {
  if (isHiddenMessage(message)) return 'hidden';
  if (isDeletedMessage(message)) return 'deleted';
  if (message.content_type === 'text') return message.content_text?.trim() ? null : 'unsupported';
  if (isStickerMessage(message)) return !stickers ? 'unsupported' : storedObject(message.media_url) ? null : 'file_not_stored';
  if (!MEDIA.has(message.content_type) || !sendableFile(message.content_type, message.media_type)) return 'unsupported';
  return storedObject(message.media_url) ? null : 'file_not_stored';
}

export type ForwardState = 'waiting' | 'sending' | 'sent' | 'failed' | 'unclear' | 'not_sent';
export interface ForwardStep {
  conversationId: string;
  messageId: string;
  /** 'failed': refused, nothing went out. 'unclear': it may have gone out. 'not_sent': never tried. */
  state: ForwardState;
  /** The server's code for a refusal, when it gave one. */
  code?: string;
}
type Answer = Pick<Response, 'ok' | 'status' | 'json'>;

/**
 * Sends each message to each chat, one request at a time: chat by chat, the messages in the order given. A step is tried
 * once and never again, whatever the answer. When no further send can work (signed out, no permission, too many sends) or
 * the connection fails, or `signal` is aborted between two sends, the rest is left 'not_sent'.
 */
export async function runForward(options: {
  /** 1 to 10, oldest first. */
  messageIds: readonly string[];
  /** 1 to 5. */
  conversationIds: readonly string[];
  send: (body: { conversation_id: string; forward_message_id: string }) => Promise<Answer>;
  onChange?: (steps: ForwardStep[]) => void;
  signal?: AbortSignal;
}): Promise<ForwardStep[]> {
  const messages = [...new Set(options.messageIds)], chats = [...new Set(options.conversationIds)];
  if (!messages.length || messages.length > MAX_FORWARD_MESSAGES || !chats.length || chats.length > MAX_FORWARD_CHATS)
    throw new RangeError('Forward 1 to 10 messages to 1 to 5 chats');
  let steps: ForwardStep[] = chats.flatMap((conversationId) => messages.map((messageId) => ({ conversationId, messageId, state: 'waiting' as const })));
  const update = (index: number, change: Partial<ForwardStep>) => {
    steps = steps.map((step, i) => (i === index ? { ...step, ...change } : step));
    options.onChange?.(steps);
  };
  for (let i = 0; i < steps.length; i++) {
    let stop = options.signal?.aborted === true;
    if (!stop) {
      update(i, { state: 'sending' });
      try {
        const answer = await options.send({ conversation_id: steps[i].conversationId, forward_message_id: steps[i].messageId });
        if (answer.ok) {
          update(i, { state: 'sent' });
          continue;
        }
        const body = ((await answer.json().catch(() => null)) ?? {}) as { code?: unknown; meta_code?: unknown };
        const code = typeof body.code === 'string' ? body.code : undefined;
        // As new-number.tsx: Meta's own code means a definite refusal; without one a server error may hide a sent message.
        // 'internal' is refused before the call to Meta (message-failure.ts).
        const unclear = typeof body.meta_code !== 'number' && code !== 'internal' && (answer.status >= 500 || code === 'send_uncertain');
        update(i, { state: unclear ? 'unclear' : 'failed', ...(code ? { code } : {}) });
        stop = [401, 403, 429].includes(answer.status);
        if (stop) i++;
      } catch {
        update(i, { state: 'unclear' });
        stop = true;
        i++;
      }
    }
    if (stop) {
      steps = steps.map((step, index) => (index >= i ? { ...step, state: 'not_sent' as const } : step));
      options.onChange?.(steps);
      break;
    }
  }
  return steps;
}
