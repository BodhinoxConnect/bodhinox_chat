import { describe, expect, it } from 'vitest';
import { SESSION_LIFETIME_MS, tokenSessionEnd, tokenSessionSlidingEnabled, TOKEN_SESSION_IDLE_MS, TOKEN_SESSION_MAX_MS } from './session-lifetime';

const DAY = 86_400_000;
const now = Date.UTC(2027, 3, 1);
const end = (ageDays: number, policy: { enrollmentOnly?: boolean; dueAt?: number } = {}, endsInDays = 60) =>
  (tokenSessionEnd({ createdAt: new Date(now - ageDays * DAY), endsAt: new Date(now + endsInDays * DAY) },
    { enrollmentOnly: policy.enrollmentOnly ?? false, dueAt: policy.dueAt === undefined ? null : new Date(now + policy.dueAt * DAY) }, now).getTime() - now) / DAY;

describe('how long a phone app session lives', () => {
  it('is on only for exactly "true"', () => {
    expect(tokenSessionSlidingEnabled({ TOKEN_SESSION_SLIDING_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE', ' true']) expect(tokenSessionSlidingEnabled({ TOKEN_SESSION_SLIDING_ENABLED: value })).toBe(false);
  });
  it('is 60 days from now, at most 180 from the sign-in, and never past a two-step deadline', () => {
    expect([SESSION_LIFETIME_MS, TOKEN_SESSION_IDLE_MS, TOKEN_SESSION_MAX_MS]).toEqual([7 * DAY, 60 * DAY, 180 * DAY]);
    expect([end(0), end(120), end(150), end(180)]).toEqual([60, 60, 30, 0]);
    expect([end(10, { dueAt: 3 }), end(178, { dueAt: 3 })]).toEqual([3, 2]);
  });
  it('is not moved forward once the deadline passed: 7 days from the sign-in, or an earlier end it already has', () => {
    expect([end(2, { enrollmentOnly: true }), end(20, { enrollmentOnly: true }), end(2, { enrollmentOnly: true }, 1)]).toEqual([5, -13, 1]);
  });
});
