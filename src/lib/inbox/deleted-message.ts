/**
 * Messages deleted by the customer, or by the business in the WhatsApp Business app (v1.1-r).
 *
 * WHATSAPP_MESSAGE_DELETE_ENABLED (web and worker, off unless exactly "true"): delete notices clear the stored
 * message and mark it. Off: they are handled as before this release and nothing is erased, marked or hidden.
 * Clearing cannot be undone, so it stays off until the owner chooses between erasing and keeping with a label.
 * Client-safe: in the browser only DELETED_PREVIEW and isDeletedMessage are useful.
 */
export function messageDeleteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_MESSAGE_DELETE_ENABLED === 'true';
}

/**
 * conversations.last_message_text when the newest message was deleted; the list shows a translated label instead.
 * It starts with an invisible word joiner, so a customer who types "[deleted]" is still shown as typed.
 */
export const DELETED_PREVIEW = '\u2060[deleted]';

export function isDeletedMessage(message: { deleted_by_customer_at?: unknown; deleted_in_phone_app_at?: unknown }): boolean {
  return !!message.deleted_by_customer_at || !!message.deleted_in_phone_app_at;
}
