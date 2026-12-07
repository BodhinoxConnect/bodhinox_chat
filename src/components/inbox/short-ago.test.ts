import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { shortAgo } from './conversation-list';

describe('shortAgo', () => {
  const now = new Date('2026-12-04T12:00:00Z');
  const ago = (ms: number) => shortAgo(new Date(now.getTime() - ms), now);

  it('keeps the row time short, like a phone chat list', () => {
    expect(ago(20_000)).toBe('now');
    expect(ago(5 * 60_000)).toBe('5m');
    expect(ago(7 * 3_600_000)).toBe('7h');
    expect(ago(3 * 86_400_000)).toBe('3d');
    expect(ago(10 * 86_400_000)).toBe('24 Nov');
  });
});
