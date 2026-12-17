// Rules for a workspace's holding message (ai_workspace_settings.holding_message). Pure and client-safe:
// the settings editor shows the same errors the API returns.
//
// The message is sent as-is on a failure path, with no placeholder filling, so "{{" and "}}" are refused
// (they would reach the customer literally), as are control characters other than a new line.

/** DB CHECK ai_workspace_settings.holding_message: 1-300 characters. */
export const HOLDING_MESSAGE_MAX_CHARS = 300;
/** Instagram's text limit is 1000 bytes; a WhatsApp text allows far more. */
export const HOLDING_MESSAGE_MAX_BYTES = 1000;

export type HoldingMessageError = 'type' | 'too_long' | 'content';
export type HoldingMessageResult = { ok: true; value: string | null } | { ok: false; error: HoldingMessageError };

// C0 controls except \n (tab and \r included), DEL and C1 controls.
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/;

/**
 * null or blank -> null (the standard message); otherwise the trimmed text, or why it is refused.
 * An AI agent's own hand-over message follows the same rules with longer limits (handoff-options.ts).
 */
export function parseHoldingMessage(value: unknown, limits: { maxChars?: number; maxBytes?: number } = {}): HoldingMessageResult {
  const { maxChars = HOLDING_MESSAGE_MAX_CHARS, maxBytes = HOLDING_MESSAGE_MAX_BYTES } = limits;
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'type' };
  const text = value.replace(/\r\n/g, '\n').trim();
  if (!text) return { ok: true, value: null };
  if ([...text].length > maxChars || new TextEncoder().encode(text).length > maxBytes)
    return { ok: false, error: 'too_long' };
  if (CONTROL.test(text) || text.includes('{{') || text.includes('}}')) return { ok: false, error: 'content' };
  return { ok: true, value: text };
}
