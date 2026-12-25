import { describe, expect, it } from 'vitest';
import { isOwnOAuthAnswer, type PendingOAuthState } from './oauth-answer';

const actor = { accountId: 'account-a', userId: 'user-a' };
const now = 1_000_000;
const pending: PendingOAuthState = { nonce: 'n'.repeat(32), ...actor, expiresAt: now };

describe('isOwnOAuthAnswer', () => {
  it('is true only for the pending state of this person and workspace', () => {
    expect(isOwnOAuthAnswer(actor, pending.nonce, pending, now)).toBe(true);
  });

  it.each<[string, string | null, PendingOAuthState | null]>([
    ['no returned state', null, pending],
    ['an empty returned state', '', pending],
    ['an empty state on both sides', '', { ...pending, nonce: '' }],
    ['another nonce', 'm'.repeat(32), pending],
    ['a nonce of another length', 'n'.repeat(31), pending],
    ['a nonce of the same length in characters only', 'é'.repeat(32), pending],
    ['another workspace', pending.nonce, { ...pending, accountId: 'account-b' }],
    ['another person', pending.nonce, { ...pending, userId: 'user-b' }],
    ['an expired sign-in', pending.nonce, { ...pending, expiresAt: now - 1 }],
    ['no pending sign-in', pending.nonce, null],
  ])('is false for %s', (_name, returned, state) => {
    expect(isOwnOAuthAnswer(actor, returned, state, now)).toBe(false);
  });
});
