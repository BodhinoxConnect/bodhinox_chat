/**
 * INBOX_WHATSAPP_EXTRAS_ENABLED (web and worker, off unless exactly "true"): contact cards, stickers and "played" on
 * voice messages (A02, 244 and 226). Off: POST /api/whatsapp/send refuses `contacts` and `sticker` as unknown types and
 * ignores `voice`, a received card is stored as an unsupported message and a "played" status is ignored, all as before.
 * Client-safe: no imports.
 */
export function whatsappExtrasEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_WHATSAPP_EXTRAS_ENABLED === 'true';
}

/**
 * INBOX_CUSTOMER_TYPING_ENABLED (web, off unless exactly "true"): the customer sees "typing" while a member writes a
 * reply (A02, 209). Alone, because the customer notices it. Off: POST /api/conversations/[id]/typing answers 404.
 */
export function customerTypingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_CUSTOMER_TYPING_ENABLED === 'true';
}

/** A sticker of a WhatsApp chat: one we sent is marked, one the customer sent is a WebP picture (a photo never is). */
export function isStickerMessage(message: {
  content_type: string; sender_type?: string; media_type?: string | null; interactive_payload?: unknown;
}): boolean {
  if (message.content_type !== 'image') return false;
  return (message.interactive_payload as { sticker?: unknown } | null | undefined)?.sticker === true
    || (message.sender_type === 'customer' && message.media_type?.split(';')[0].trim().toLowerCase() === 'image/webp');
}

/** What the send route answers for a card or a sticker that did not go out; keys of Inbox.extras.refused. */
const EXTRAS_REFUSALS = ['contacts_invalid', 'contact_no_phone', 'contact_not_found', 'phone_masked', 'sticker_invalid', 'sticker_too_large', 'internal'] as const;
export type ExtrasRefusal = (typeof EXTRAS_REFUSALS)[number];
export function extrasRefusalOf(body: unknown): ExtrasRefusal | null {
  const code = (body as { code?: unknown } | null | undefined)?.code;
  return EXTRAS_REFUSALS.find((known) => known === code) ?? null;
}
