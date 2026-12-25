/** The Webchat.errors key for a server error code; anything unknown falls back. */
const KNOWN = ['invalid_request', 'invalid_domain', 'invalid_image', 'duplicate_name', 'not_found', 'plan_limit', 'popup_limit', 'number_not_found'] as const;
export type WebchatErrorKey = (typeof KNOWN)[number] | 'loadFailed' | 'saveFailed';

export function errorMessageKey(code: string | undefined, fallback: 'loadFailed' | 'saveFailed'): WebchatErrorKey {
  return (KNOWN as readonly string[]).includes(code ?? '') ? (code as WebchatErrorKey) : fallback;
}
