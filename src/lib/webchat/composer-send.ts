// V1.2 website chat in the team inbox (v1.2-w3): a team reply to a web chat, from the inbox composer
// (POST /api/whatsapp/send, third branch). Server only.
//
// One worker tenant transaction and no network call: the reply is stored as 'sent' and the visitor's
// next poll picks it up (GET messages marks it delivered, POST read marks it read). With no provider
// call there is nothing to re-send blindly, so no outbound intent is created. The route has already
// checked the member's role, rate limit, visibility and per-channel access; this module re-checks the
// conversation (this workspace, channel 'webchat', widget still serving) under a row lock, validates
// the content, inserts the message and moves the conversation preview. Nothing here logs content.
import { appOrigin } from '@/lib/auth/csrf';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { authorizeObject } from '@/lib/storage/policy';
import { mediaObjectUrl } from '@/lib/storage/client';
import { cleanUploadName, webchatFileAllowed, type WebchatFileMime } from './capabilities';
import { pauseForAgentReply } from '@/lib/inbox/automation-pause';
import { cleanChatText, webchatAiEnabled, webchatFlowsEnabled } from './config';

export type WebchatSendCode = 'not_found' | 'widget_off' | 'invalid_request' | 'unsupported_media' | 'channel_not_supported';

export class WebchatSendError extends Error {
  constructor(readonly code: WebchatSendCode, readonly status: number) {
    super(code);
    this.name = 'WebchatSendError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const WEBCHAT_CAPTION_MAX = 1024;
export const WEBCHAT_FILENAME_MAX = 255;
const CHAT_MEDIA = 'chat-media';

export interface WebchatComposerInput {
  accountId: string;
  userId: string;
  conversationId: string;
  messageType: unknown;
  contentText?: unknown;
  mediaUrl?: unknown;
  filename?: unknown;
  replyToMessageId?: unknown;
}

/** The text of a text reply (cleaned, 1..4000), else invalid_request. */
export function webchatReplyText(input: unknown): string {
  const text = cleanChatText(input);
  if (!text) throw new WebchatSendError('invalid_request', 400);
  return text;
}

/** An optional image caption: cleaned, at most 1024; empty is none. */
export function webchatCaption(input: unknown): string | null {
  if (input === undefined || input === null || input === '') return null;
  const text = cleanChatText(input);
  if (text === null && typeof input === 'string' && !input.trim()) return null;
  if (!text || text.length > WEBCHAT_CAPTION_MAX) throw new WebchatSendError('invalid_request', 400);
  return text;
}

/**
 * The object key a media URL names, when it is this app's media link to an object of this workspace in
 * `bucket` (relative `/api/media/object?bucket=chat-media&key=account-<id>/...`, or the same on this
 * app's origin); else unsupported_media. The composer sends chat-media, a flow step (left-e) flow-media.
 */
export function webchatMediaKey(mediaUrl: unknown, accountId: string, origin: string, bucket: 'chat-media' | 'flow-media' = CHAT_MEDIA): string {
  if (typeof mediaUrl !== 'string' || !mediaUrl || mediaUrl.length > 2048) throw new WebchatSendError('unsupported_media', 400);
  let url: URL;
  try {
    url = new URL(mediaUrl, origin);
  } catch {
    throw new WebchatSendError('unsupported_media', 400);
  }
  const key = url.searchParams.get('key') ?? '';
  if (url.origin !== new URL(origin).origin || url.pathname !== '/api/media/object' || url.hash
    || url.searchParams.get('bucket') !== bucket || url.searchParams.getAll('key').length !== 1
    || !key.startsWith(`account-${accountId.toLowerCase()}/`)) throw new WebchatSendError('unsupported_media', 400);
  try {
    authorizeObject(bucket, key, { accountId, role: 'owner' }, 'read');
  } catch {
    throw new WebchatSendError('unsupported_media', 400);
  }
  return key;
}

/** Only text, image and document go to a web chat; every other kind is refused before any read. */
export function webchatMessageKind(messageType: unknown): 'text' | 'image' | 'document' {
  if (messageType === 'text' || messageType === 'image' || messageType === 'document') return messageType;
  throw new WebchatSendError('channel_not_supported', 409);
}

function inWorkspace<T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  return withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
}

interface PlannedRow { contentType: 'text' | 'image' | 'document'; text: string | null; mediaUrl: string | null; mediaType: string | null; preview: string }

/** Stores the team's reply to a web chat as 'sent'; returns the message id. */
export async function sendWebchatFromComposer(input: WebchatComposerInput, origin: string = appOrigin()): Promise<{ messageId: string }> {
  if (!UUID.test(input.accountId) || !UUID.test(input.conversationId) || !UUID.test(input.userId))
    throw new WebchatSendError('not_found', 404);
  const kind = webchatMessageKind(input.messageType);
  // Content checks that need no database come first.
  const text = kind === 'text' ? webchatReplyText(input.contentText) : null;
  const caption = kind === 'image' ? webchatCaption(input.contentText) : null;
  const key = kind === 'text' ? null : webchatMediaKey(input.mediaUrl, input.accountId, origin);
  let replyTo: string | null = null;
  if (input.replyToMessageId !== undefined && input.replyToMessageId !== null && input.replyToMessageId !== '') {
    if (typeof input.replyToMessageId !== 'string' || !UUID.test(input.replyToMessageId)) throw new WebchatSendError('invalid_request', 400);
    replyTo = input.replyToMessageId;
  }

  return inWorkspace(input.accountId, async (tx) => {
    const [conversation] = await tx.$queryRaw<{ id: string; serving: boolean }[]>`
      SELECT c.id::text AS id, (w.enabled AND w.deleted_at IS NULL) AS serving
      FROM conversations c JOIN web_widgets w ON w.account_id=c.account_id AND w.id=c.web_widget_id
      WHERE c.account_id=${input.accountId}::uuid AND c.id=${input.conversationId}::uuid AND c.channel='webchat'
      FOR UPDATE OF c`;
    if (!conversation) throw new WebchatSendError('not_found', 404);
    // A widget that no longer serves visitors: the reply could never be read.
    if (!conversation.serving) throw new WebchatSendError('widget_off', 409);
    if (replyTo) {
      const [quoted] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messages
        WHERE account_id=${input.accountId}::uuid AND conversation_id=${input.conversationId}::uuid AND id=${replyTo}::uuid`;
      if (!quoted) throw new WebchatSendError('invalid_request', 400);
    }
    let row: PlannedRow;
    if (kind === 'text') {
      row = { contentType: 'text', text, mediaUrl: null, mediaType: null, preview: text! };
    } else {
      const [object] = await tx.$queryRaw<{ content_type: string; byte_size: bigint | number }[]>`
        SELECT content_type, byte_size FROM media_objects
        WHERE account_id=${input.accountId}::uuid AND bucket=${CHAT_MEDIA} AND object_key=${key}`;
      const mime = object?.content_type?.toLowerCase().split(';')[0].trim() ?? '';
      const allowed = object ? webchatFileAllowed(mime, Number(object.byte_size), 'agent') : { ok: false as const };
      if (!allowed.ok || allowed.type !== kind) throw new WebchatSendError('unsupported_media', 400);
      const mediaUrl = mediaObjectUrl(CHAT_MEDIA, key!);
      if (kind === 'image') {
        row = { contentType: 'image', text: caption, mediaUrl, mediaType: mime, preview: caption ?? '[image]' };
      } else {
        const raw = typeof input.filename === 'string' && input.filename ? input.filename : key!.split('/').pop();
        const name = cleanUploadName(raw, mime as WebchatFileMime).slice(0, WEBCHAT_FILENAME_MAX);
        row = { contentType: 'document', text: name, mediaUrl, mediaType: mime, preview: '[document]' };
      }
    }
    const [stored] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,
        content_type,content_text,media_url,media_type,status,sent_at,reply_to_message_id)
      VALUES(${input.accountId}::uuid,${input.conversationId}::uuid,'agent',${input.userId}::uuid,${row.contentType},
        ${row.text},${row.mediaUrl},${row.mediaType},'sent',now(),${replyTo}::uuid)
      RETURNING id::text AS id`;
    // v1.5-i, left-e: with the website chat AI or flows on, a team reply makes the bot stand down in this chat (as on
    // WhatsApp). Both off: nothing automatic runs on a web chat, so nothing is paused.
    if (webchatAiEnabled() || webchatFlowsEnabled()) await pauseForAgentReply(tx, input.accountId, input.conversationId, input.userId);
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${row.preview}, last_message_at=now(), updated_at=now()
      WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid`;
    return { messageId: stored.id };
  });
}
