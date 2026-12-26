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
