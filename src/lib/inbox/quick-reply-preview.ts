// How a saved reply reads in a list. Client-safe.
import { interactivePayloadPreviewText } from '@/lib/whatsapp/interactive';
import type { QuickReply } from '@/types';

/** One line: the text, the buttons message, or a file's caption (its name without one). */
export function quickReplyPreview(qr: QuickReply): string {
  if (qr.kind === 'interactive' && qr.interactive_payload) return interactivePayloadPreviewText(qr.interactive_payload);
  return qr.content_text || qr.media?.filename || '';
}

/** False for a media reply whose file was deleted from the library: it waits in settings for another file. */
export const isUsableQuickReply = (qr: QuickReply): boolean => qr.kind !== 'media' || !!qr.media;
