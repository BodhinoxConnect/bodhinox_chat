/**
 * Messages hidden from the team ("delete for me", v2.4-j).
 *
 * HIDE_MESSAGE_ENABLED (web and worker, off unless exactly "true"): agents and above can hide a message, admins and
 * owners can show it again. Off: there is no hide or unhide action and no read filter (every message query is the one
 * before v2.4-j), so messages hidden while it was on show again until it is back on. The customer always keeps the message: WhatsApp and
 * Instagram do not let a business delete a message for the customer, and nothing here calls Meta.
 * Client-safe: no imports.
 */
export function hideMessagesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.HIDE_MESSAGE_ENABLED === 'true';
}

/**
 * conversations.last_message_text when the newest message was hidden; the list shows a translated label instead.
 * It starts with an invisible word joiner, so a customer who types "[hidden]" is still shown as typed.
 */
export const HIDDEN_PREVIEW = '\u2060[hidden]';

export function isHiddenMessage(message: { hidden_at?: unknown }): boolean {
  return !!message.hidden_at;
}
