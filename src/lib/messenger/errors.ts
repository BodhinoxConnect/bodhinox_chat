// Fixed Messenger error codes (v2.3-f). Routes answer with the code only, never Meta's text; the screen has the words.
const STATUS = {
  forbidden: 403,
  invalid_request: 400,
  not_found: 404,
  // The sign-in is missing, expired, changed, or somebody else's.
  state_mismatch: 400,
  // Another workspace has this Page connected. Which one is never said.
  page_in_use: 409,
  // Another change to the same Page is still running (page-subscription.ts).
  page_busy: 409,
  messenger_token_invalid: 409,
  // A permission, or a task on the Page, that the person who signed in does not have.
  messenger_permission_missing: 409,
  // Sending: refused before anything is recorded.
  channel_not_supported: 409,
  messenger_page_disconnected: 409,
  messenger_window_closed: 409,
  contact_blocked: 409,
  text_too_long: 400,
  unsupported_media: 400,
  file_too_large: 413,
  // Sending: Meta's refusal of this person or this file; the message is stored as failed.
  recipient_unavailable: 409,
  media_refused: 409,
  // Sending: nobody knows whether it arrived. The message is stored as unknown and is never sent again.
  delivery_uncertain: 409,
  rate_limited: 429,
  meta_error: 502,
  save_failed: 500,
} as const;
export type MessengerErrorCode = keyof typeof STATUS;

/** An expected Messenger failure with a fixed code (never Meta's message). */
export class MessengerError extends Error {
  readonly status: number;
  /** `messageId`: our stored row of a send that failed or is unclear. */
  constructor(readonly code: MessengerErrorCode, readonly messageId?: string) {
    super(`Messenger: ${code}`);
    this.name = 'MessengerError';
    this.status = STATUS[code];
  }
}
