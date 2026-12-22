import { timingSafeEqual } from 'node:crypto';

/** The signed state of a sign-in at another service that is still under way (its cookie). */
export interface PendingOAuthState { nonce: string; accountId: string; userId: string; expiresAt: number }

/**
 * Whether a callback answer carries the state of the sign-in this person started. Any site can open a callback
 * address with made-up values, so only an own answer may end the pending sign-in (clear its state cookie).
 */
export function isOwnOAuthAnswer(
  actor: { accountId: string; userId: string },
  returned: string | null,
  pending: PendingOAuthState | null,
  now = Date.now(),
): boolean {
  if (!pending || !returned) return false;
  const given = Buffer.from(returned), expected = Buffer.from(pending.nonce);
  return given.length === expected.length && timingSafeEqual(given, expected)
    && pending.accountId === actor.accountId && pending.userId === actor.userId && pending.expiresAt >= now;
}
