// A reply typed in the inbox to a Messenger chat (v2.3-f). POST /api/whatsapp/send calls it when the chat's row says 'messenger' and the
// switch is on; it has already checked the member's role, their rate limit and that they see the chat.
//
//   1. content: a text, or one photo, video, audio or file of this workspace's own storage, up to 25 MB;
//   2. one worker transaction, no network: every check of sender.ts, the quoted message, the pause of automatic replies as for
//      Instagram, and the message row as 'sending'. A refusal up to here throws and leaves nothing behind;
//   3. dispatchOnceOrUncertain('msgr_send:<message row>') -> sender.ts;
//   4. the row becomes 'sent' with Meta's mid, 'failed' (its reason in interactive_payload.messenger.failure) or 'unknown'. An unknown
//      one is never sent again and never cleared by itself: somebody looks in Facebook's inbox first.
// `requestId` (a uuid of the browser's, one per press on Send) makes a repeated request answer for the first message.
import { appOrigin } from '@/lib/auth/csrf';
import { pauseForAgentReply } from '@/lib/inbox/automation-pause';
import { asWorker } from '@/lib/instagram/connection';
import { dispatchOnceOrUncertain, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { stableUuid } from '@/lib/payments/ledger';
import { mediaObjectUrl } from '@/lib/storage/client';
import { getMediaHead, providerMediaUrl } from '@/lib/storage/server';
import type { MediaContext } from '@/lib/storage/policy';
import { MESSENGER_LIMITS } from './config';
import { MessengerError, type MessengerErrorCode } from './errors';
import type { MessengerContent } from './graph';
import { cleanText } from './parse';
import { checkMessengerSend, MessengerNotSentError, messengerRefusal, quotableMid, sendMessengerMessage, type MessengerSend } from './sender';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The composer's kinds of file, Meta's names for them and what the stored file must be. */
const FILES = {
  image: { type: 'image', mime: /^image\// }, video: { type: 'video', mime: /^video\// },
  audio: { type: 'audio', mime: /^audio\// }, document: { type: 'file', mime: /./ },
} as const;

export interface MessengerComposerInput {
  member: Required<MediaContext>;
  conversationId: string;
  messageType: unknown;
  contentText?: unknown;
  mediaUrl?: unknown;
  replyToMessageId?: unknown;
  requestId?: unknown;
}

export interface MessengerComposerResult { messageId: string; /** Meta's mid. */ providerMessageId: string }

interface StoredContent { content: MessengerContent; type: string; text: string | null; mediaUrl: string | null }

async function contentOf(input: MessengerComposerInput): Promise<StoredContent> {
  const { messageType, contentText, mediaUrl, member } = input;
  const text = typeof contentText === 'string' ? cleanText(contentText) : '';
  if (messageType === 'text') return { content: { text }, type: 'text', text, mediaUrl: null };
  if (typeof messageType !== 'string' || !Object.hasOwn(FILES, messageType)) throw new MessengerError('channel_not_supported');
  const { type, mime } = FILES[messageType as keyof typeof FILES];
  // Messenger has no words on a file: refused, not dropped. A document's text is its name, shown in our own chat only.
  if (messageType !== 'document' && text.trim()) throw new MessengerError('invalid_request');
  // Only a file of ours: its size and type are known, and Meta gets an address that ends after 15 minutes.
  const file = await getMediaHead(member, mediaUrl);
  if (!file || !mime.test(file.contentType)) throw new MessengerError('unsupported_media');
  if (file.size > MESSENGER_LIMITS.fileBytes) throw new MessengerError('file_too_large');
  const { searchParams } = new URL(mediaUrl as string, appOrigin());
  return {
    content: { type, url: await providerMediaUrl(member.accountId, mediaUrl as string) },
    type: messageType, text: text.trim().slice(0, 255) || null,
    // Written as every message carries it, whatever address the browser gave: who may read the file is found by it.
    mediaUrl: mediaObjectUrl(searchParams.get('bucket')!, searchParams.get('key')!),
  };
}

const optionalId = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw new MessengerError('invalid_request');
  return value.toLowerCase();
};

interface Row { id: string; status: string; message_id: string | null; failure: MessengerErrorCode | null; same: boolean }

/** What became of the message this request already made. Still 'sending' is unclear as well: it may be on its way. */
function outcomeOf(row: Row): MessengerComposerResult {
  if (!row.same) throw new MessengerError('invalid_request');
  if (row.status === 'failed') throw new MessengerError(row.failure ?? 'meta_error', row.id);
  if (row.status === 'sending' || row.status === 'unknown' || !row.message_id) throw new MessengerError('delivery_uncertain', row.id);
  return { messageId: row.id, providerMessageId: row.message_id };
}

export async function sendMessengerFromComposer(input: MessengerComposerInput): Promise<MessengerComposerResult> {
  const { member, conversationId } = input, { accountId, userId } = member;
  if (!UUID.test(conversationId)) throw new MessengerError('not_found');
  const replyTo = optionalId(input.replyToMessageId), requestId = optionalId(input.requestId);
  const { content, ...stored } = await contentOf(input);
  const id = stableUuid(`messenger:${accountId}:${userId}:${conversationId}:${requestId ?? crypto.randomUUID()}`);
  const send: MessengerSend = { accountId, conversationId, sender: 'staff', member, content };

  const earlier = await asWorker(accountId, async (tx) => {
    const find = async () => (await tx.$queryRaw<Row[]>`SELECT id::text AS id, status, message_id, interactive_payload#>>'{messenger,failure}' AS failure,
        (content_type=${stored.type} AND content_text IS NOT DISTINCT FROM ${stored.text} AND media_url IS NOT DISTINCT FROM ${stored.mediaUrl}) AS same
      FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND id=${id}::uuid`)[0];
    const known = requestId ? await find() : undefined;
    if (known) return known;
    await checkMessengerSend(tx, send);
    if (replyTo) {
      const [quoted] = await tx.$queryRaw<{ message_id: string | null }[]>`SELECT message_id FROM messages
        WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND id=${replyTo}::uuid`;
      if (!quoted) throw new MessengerError('invalid_request');
      send.replyToMid = quotableMid(quoted.message_id);
    }
    const added = await tx.$executeRaw`INSERT INTO messages(id,account_id,conversation_id,sender_type,sender_id,content_type,content_text,media_url,status,reply_to_message_id)
      VALUES(${id}::uuid,${accountId}::uuid,${conversationId}::uuid,'agent',${userId}::uuid,${stored.type},${stored.text},${stored.mediaUrl},'sending',${replyTo}::uuid)
      ON CONFLICT (id) DO NOTHING`;
    if (!added) {
      // The same request a moment ago: the insert waited until it had committed.
      const first = await find();
      if (!first) throw new MessengerError('invalid_request');
      return first;
    }
    await pauseForAgentReply(tx, accountId, conversationId, userId);
    return null;
  });
  if (earlier) return outcomeOf(earlier);

  let mid: string;
  try {
    mid = (await dispatchOnceOrUncertain(accountId, `msgr_send:${id}`, () => sendMessengerMessage(send))).messageId;
  } catch (error) {
    const code = error instanceof UncertainDispatchError ? 'delivery_uncertain' : error instanceof MessengerNotSentError ? error.code : messengerRefusal(error);
    await asWorker(accountId, (tx) => code === 'delivery_uncertain'
      ? tx.$executeRaw`UPDATE messages SET status='unknown' WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='sending'`
      : tx.$executeRaw`UPDATE messages SET status='failed', interactive_payload=${JSON.stringify({ messenger: { failure: code } })}::jsonb
          WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='sending'`)
      .catch(() => console.error('[messenger] outcome of a send not saved'));
    throw new MessengerError(code, id);
  }

  await asWorker(accountId, async (tx) => {
    // Meta's echo of this message can come first, or right now. Storing it holds this chat's row, so it is before this (and replaced) or after (and skipped).
    await tx.$queryRaw`SELECT 1 AS one FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`;
    await tx.$executeRaw`DELETE FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND message_id=${mid}
      AND id<>${id}::uuid AND sender_type='agent' AND interactive_payload#>>'{messenger,external_echo}'='true'`;
    await tx.$executeRaw`UPDATE messages SET status='sent', message_id=${mid} WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='sending'`;
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${stored.type === 'text' ? stored.text : `[${stored.type}]`}, last_message_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
  }).catch(() => {
    // Meta has it: "not sent" would make somebody send it twice.
    console.error('[messenger] outcome of a send not saved');
    throw new MessengerError('delivery_uncertain', id);
  });
  return { messageId: id, providerMessageId: mid };
}
