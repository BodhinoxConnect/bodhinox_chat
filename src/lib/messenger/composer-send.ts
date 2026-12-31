// A reply typed in the inbox to a Messenger chat (v2.3-f). POST /api/whatsapp/send calls it when the chat's row says 'messenger' and the
// switch is on; it has already checked the member's role, their rate limit and that they see the chat.
//
//   1. content: a text, or one photo, video, audio or file of this workspace's own storage, up to 25 MB;
//   2. one worker transaction, no network: every check of sender.ts, the quoted message, the pause of automatic replies as for
//      Instagram, and the message row as 'sending'. A refusal up to here throws and leaves nothing behind;
//   3. dispatchOnceOrUncertain('msgr_send:<message row>') -> sender.ts;
//   4. the row becomes 'sent' with Meta's mid, 'failed' (its reason in interactive_payload.messenger.failure) or 'unknown'. An unknown
//      one is never sent again: somebody looks in Facebook's inbox first. Only the send record can clear it, when it has Meta's mid.
// `requestId` (a uuid of the browser's, one per press on Send) makes a repeated request answer for the first message.
import { appOrigin } from '@/lib/auth/csrf';
import type { TenantTransaction } from '@/lib/db/tenant';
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

interface Stored { type: string; text: string | null; mediaUrl: string | null }

/** What the message row will say. Asks nobody, so a repeated request is known by it also when its file is gone. */
function storedOf({ messageType, contentText, mediaUrl }: MessengerComposerInput): Stored {
  const text = typeof contentText === 'string' ? cleanText(contentText) : '';
  if (messageType === 'text') return { type: 'text', text, mediaUrl: null };
  if (typeof messageType !== 'string' || !Object.hasOwn(FILES, messageType)) throw new MessengerError('channel_not_supported');
  // Messenger has no words on a file: refused, not dropped. A document's text is its name, shown in our own chat only.
  if (messageType !== 'document' && text.trim()) throw new MessengerError('invalid_request');
  // Written as every message carries it, whatever address the browser gave: who may read the file is found by it.
  const address = typeof mediaUrl === 'string' && URL.canParse(mediaUrl, appOrigin()) ? new URL(mediaUrl, appOrigin()).searchParams : null;
  const bucket = address?.get('bucket'), key = address?.get('key');
  if (!bucket || !key) throw new MessengerError('unsupported_media');
  return { type: messageType, text: text.trim().slice(0, 255) || null, mediaUrl: mediaObjectUrl(bucket, key) };
}

async function contentOf({ member, mediaUrl }: MessengerComposerInput, stored: Stored): Promise<MessengerContent> {
  if (stored.type === 'text') return { text: stored.text! };
  const { type, mime } = FILES[stored.type as keyof typeof FILES];
  // Only a file of ours: its size and type are known, and Meta gets an address that ends after 15 minutes.
  const file = await getMediaHead(member, mediaUrl);
  if (!file || !mime.test(file.contentType)) throw new MessengerError('unsupported_media');
  if (file.size > MESSENGER_LIMITS.fileBytes) throw new MessengerError('file_too_large');
  return { type, url: await providerMediaUrl(member.accountId, mediaUrl as string) };
}

const optionalId = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw new MessengerError('invalid_request');
  return value.toLowerCase();
};

interface Row { id: string; status: string; message_id: string | null; failure: MessengerErrorCode | null; same: boolean }

/** What became of the message this request already made. Still 'sending' is unclear as well: it may be on its way. */
async function outcomeOf(row: Row, accountId: string, conversationId: string): Promise<MessengerComposerResult> {
  if (!row.same) throw new MessengerError('invalid_request');
  if (row.status === 'failed') throw new MessengerError(row.failure ?? 'meta_error', row.id);
  if (row.status === 'sending' || row.status === 'unknown') {
    // The send record can know more: Meta took the message, and then our server stopped or could not store it.
    const [accepted] = await asWorker(accountId, (tx) => tx.$queryRaw<{ mid: string | null }[]>`SELECT result->>'messageId' AS mid FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${sendKey(row.id)}`} AND status='accepted'`);
    if (accepted?.mid) return settle(accountId, conversationId, row.id, accepted.mid, null);
  }
  if (row.status === 'sending' || row.status === 'unknown' || !row.message_id) throw new MessengerError('delivery_uncertain', row.id);
  return { messageId: row.id, providerMessageId: row.message_id };
}

const sendKey = (id: string) => `msgr_send:${id}`;

const markUnknown = (accountId: string, id: string) => asWorker(accountId, (tx) => tx.$executeRaw`UPDATE messages SET status='unknown'
  WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='sending'`);

/** Meta has the message: the row gets its mid. `preview`: the chat's last message; null when it is settled later, as newer ones may have come. */
async function settle(accountId: string, conversationId: string, id: string, mid: string, preview: string | null): Promise<MessengerComposerResult> {
  try {
    await asWorker(accountId, async (tx) => {
      // Meta's echo of this message can come first, or right now. storeEcho takes this row before it writes, so it is before this (and replaced) or after (and skipped).
      await tx.$queryRaw`SELECT 1 AS one FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`;
      await tx.$executeRaw`DELETE FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND message_id=${mid}
        AND id<>${id}::uuid AND sender_type='agent' AND interactive_payload#>>'{messenger,external_echo}'='true'`;
      await tx.$executeRaw`UPDATE messages SET status='sent', message_id=${mid} WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status IN ('sending','unknown')`;
      if (preview !== null) {
        await tx.$executeRaw`UPDATE conversations SET last_message_text=${preview}, last_message_at=now(), updated_at=now()
          WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
        // v2.3-g: the flow that waits in this chat yields to the person, as on WhatsApp and Instagram: it must not take the next message as its answer.
        await tx.$executeRaw`UPDATE flow_runs SET status='paused_by_agent', ended_at=now(), end_reason='agent_replied'
          WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND status='active'`;
      }
    });
  } catch {
    // Meta has it: "not sent" would make somebody send it twice.
    console.error('[messenger] outcome of a send not saved');
    await markUnknown(accountId, id).catch(() => undefined);
    throw new MessengerError('delivery_uncertain', id);
  }
  return { messageId: id, providerMessageId: mid };
}

export async function sendMessengerFromComposer(input: MessengerComposerInput): Promise<MessengerComposerResult> {
  const { member, conversationId } = input, { accountId, userId } = member;
  if (!UUID.test(conversationId)) throw new MessengerError('not_found');
  const replyTo = optionalId(input.replyToMessageId), requestId = optionalId(input.requestId);
  const stored = storedOf(input);
  const id = stableUuid(`messenger:${accountId}:${userId}:${conversationId}:${requestId ?? crypto.randomUUID()}`);
  const find = async (tx: TenantTransaction) => (await tx.$queryRaw<Row[]>`SELECT id::text AS id, status, message_id, interactive_payload#>>'{messenger,failure}' AS failure,
      (content_type=${stored.type} AND content_text IS NOT DISTINCT FROM ${stored.text} AND media_url IS NOT DISTINCT FROM ${stored.mediaUrl}
        AND reply_to_message_id IS NOT DISTINCT FROM ${replyTo}::uuid) AS same
    FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND id=${id}::uuid`)[0];
  const known = requestId ? await asWorker(accountId, find) : undefined;
  if (known) return outcomeOf(known, accountId, conversationId);
  const send: MessengerSend = { accountId, conversationId, sender: 'staff', member, content: await contentOf(input, stored) };

  const earlier = await asWorker(accountId, async (tx) => {
    // Again: the same request may have come while the file was read.
    const meanwhile = requestId ? await find(tx) : undefined;
    if (meanwhile) return meanwhile;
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
      const first = await find(tx);
      if (!first) throw new MessengerError('invalid_request');
      return first;
    }
    await pauseForAgentReply(tx, accountId, conversationId, userId);
    return null;
  });
  if (earlier) return outcomeOf(earlier, accountId, conversationId);

  let mid: string;
  try {
    mid = (await dispatchOnceOrUncertain(accountId, sendKey(id), () => sendMessengerMessage(send))).messageId;
  } catch (error) {
    const code = error instanceof UncertainDispatchError ? 'delivery_uncertain' : error instanceof MessengerNotSentError ? error.code : messengerRefusal(error);
    await (code === 'delivery_uncertain' ? markUnknown(accountId, id)
      : asWorker(accountId, (tx) => tx.$executeRaw`UPDATE messages SET status='failed', interactive_payload=${JSON.stringify({ messenger: { failure: code } })}::jsonb
          WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='sending'`))
      .catch(() => console.error('[messenger] outcome of a send not saved'));
    throw new MessengerError(code, id);
  }
  return settle(accountId, conversationId, id, mid, stored.type === 'text' ? stored.text : `[${stored.type}]`);
}
