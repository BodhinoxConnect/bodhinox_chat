// A01 (227): what POST /api/whatsapp/send sends for a forward_message_id. Read from the stored message as the member may see
// it, never from the browser. Server only. Nothing is logged.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { mediaFilename } from '@/lib/media/filename';
import type { ContentType } from '@/types';
import { messageBeingRemoved } from './chat-delete-guard';
import { forwardRefusal, sendableFile, storedObject } from './forward';
import { isUuid } from './labels';
import { conversationVisible, messageNotHidden } from './visibility-sql';
import { isStickerMessage, whatsappExtrasEnabled } from './whatsapp-extras';

export class ForwardError extends Error {
  /** not_found (404); message_not_forwardable, file_not_stored (409). */
  constructor(readonly code: 'not_found' | 'message_not_forwardable' | 'file_not_stored', readonly status: 404 | 409) {
    super(code);
    this.name = 'ForwardError';
  }
}

export interface ForwardContent {
  /** 'sticker' is checked again by extras-send.ts, as every sticker is. */
  message_type: 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker';
  content_text: string | null;
  media_url: string | null;
  filename: string | null;
}

interface Row {
  channel: string | null; sender_type: string; interactive_payload: unknown;
  content_type: ContentType; content_text: string | null; media_url: string | null; media_type: string | null; created_at: Date | null;
  hidden_at: Date | null; deleted_by_customer_at: Date | null; deleted_in_phone_app_at: Date | null;
}

export async function loadForwardContent(ctx: TenantContext, messageId: unknown): Promise<ForwardContent> {
  if (!isUuid(messageId)) throw new ForwardError('not_found', 404);
  return withTenant(ctx, async (tx) => {
    // A message being cleared (A01 225) counts as gone: its file could go before the copy that needs it is stored.
    const [message] = await tx.$queryRaw<Row[]>(Prisma.sql`
      SELECT c.channel, m.sender_type, m.interactive_payload, m.content_type, m.content_text, m.media_url, m.media_type, m.created_at, m.hidden_at, m.deleted_by_customer_at, m.deleted_in_phone_app_at
      FROM messages m JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      WHERE m.account_id=${ctx.accountId}::uuid AND m.id=${messageId}::uuid AND ${conversationVisible('c')}${messageNotHidden('m')}
        AND NOT ${messageBeingRemoved()}`);
    if (!message) throw new ForwardError('not_found', 404);
    const refusal = forwardRefusal(message, whatsappExtrasEnabled() && (message.channel ?? 'whatsapp') === 'whatsapp');
    if (refusal) throw refusal === 'file_not_stored' ? new ForwardError(refusal, 409) : new ForwardError('message_not_forwardable', 409);
    const message_type = message.content_type as ForwardContent['message_type'];
    if (message_type === 'text') return { message_type, content_text: message.content_text, media_url: null, filename: null };
    const object = storedObject(message.media_url)!;
    // The row goes with the object (erased contact, deleted file), so no row is a file that is no longer there; deleted_at: it is about to go.
    const [stored] = await tx.$queryRaw<{ content_type: string }[]>`SELECT content_type FROM media_objects
      WHERE account_id=${ctx.accountId}::uuid AND bucket=${object.bucket} AND object_key=${object.key} AND deleted_at IS NULL`;
    if (!stored) throw new ForwardError('file_not_stored', 409);
    if (isStickerMessage(message)) return { message_type: 'sticker', content_text: null, media_url: message.media_url, filename: null };
    if (!sendableFile(message_type, stored.content_type)) throw new ForwardError('message_not_forwardable', 409);
    return {
      message_type,
      content_text: message_type === 'audio' ? null : message.content_text,
      media_url: message.media_url,
      filename: message_type === 'document' ? mediaFilename({
        content_type: message_type, content_text: message.content_text ?? undefined, media_url: `/${object.key}`,
        media_type: stored.content_type, created_at: (message.created_at ?? new Date()).toISOString(),
      }) : null,
    };
  });
}
