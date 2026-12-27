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
  rate_limited: 429,
  meta_error: 502,
  save_failed: 500,
} as const;
export type MessengerErrorCode = keyof typeof STATUS;

/** An expected Messenger failure with a fixed code (never Meta's message). */
export class MessengerError extends Error {
  readonly status: number;
  constructor(readonly code: MessengerErrorCode) {
    super(`Messenger: ${code}`);
    this.name = 'MessengerError';
    this.status = STATUS[code];
  }
}
