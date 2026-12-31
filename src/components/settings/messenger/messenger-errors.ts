/** Every code the /api/messenger routes and the login's return address can send, each with its sentence in Settings.messenger.errors. */
const CODES = [
  'not_found', 'forbidden', 'invalid_request', 'state_mismatch', 'plan_limit', 'page_in_use', 'page_busy', 'messenger_token_invalid',
  'messenger_permission_missing', 'rate_limited', 'meta_error', 'save_failed', 'signed_out', 'denied',
] as const;
type Code = (typeof CODES)[number];
export type MessengerErrorKey = `errors.${Code | 'generic' | 'demo' | 'tooMany' | 'pageNotShared'}`;

const known = (code: unknown): code is Code => (CODES as readonly unknown[]).includes(code);

/** The sentence of a code; anything else (also what somebody typed into the address) is the general one. */
export const errorKey = (code: unknown): MessengerErrorKey => (known(code) ? `errors.${code}` : 'errors.generic');

/** The sentence of a Page that could not be connected: here `not_found` means the login did not share it. */
export const pageErrorKey = (code: unknown): MessengerErrorKey => (code === 'not_found' ? 'errors.pageNotShared' : errorKey(code));

/** The sentence of a refused request. Our own limit and the demo workspace answer in the app's usual shapes, without a code in `error`. */
export function answerErrorKey(json: Record<string, unknown>): MessengerErrorKey {
  if (json.code === 'demo_workspace') return 'errors.demo';
  if (!known(json.error) && typeof json.retry_after_seconds === 'number') return 'errors.tooMany';
  return errorKey(json.error);
}
