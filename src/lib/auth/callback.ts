/** Require a local path before putting user-supplied text in a redirect. */
export const DEFAULT_NEXT_PATH = '/dashboard';
/** `next` of the links mailed for the phone app: the pages they open then say to go back to it. A mark, never an address to open. */
export const PHONE_APP_NEXT_PATH = '/dashboard?from=app';
export function postLoginPath(invite: string | null, next: string | null, mfaRequired = false): string {
  const destination = invite ? `/join/${encodeURIComponent(invite)}` : safeNextPath(next);
  return mfaRequired ? `/mfa?next=${encodeURIComponent(destination)}` : destination;
}
export function safeNextPath(
  raw: string | null | undefined,
  fallback = DEFAULT_NEXT_PATH
): string {
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim();
  if (
    !value ||
    value.length > 2048 ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    return fallback;
  return value;
}
