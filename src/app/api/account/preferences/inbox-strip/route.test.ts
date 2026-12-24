import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ stored: null as string | null, saved: [] as unknown[], limited: false }));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({ accountId: 'tenant-a', userId: 'user-a', role: 'viewer' }),
  toErrorResponse: () => Response.json({ error: 'Denied' }, { status: 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (key: string) => {
    h.saved.push(['limit', key]);
    return { success: !h.limited };
  },
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/settings/member-preferences', () => ({
  getInboxStripMode: async () => h.stored,
  saveInboxStripMode: async (ctx: unknown, mode: string) => { h.saved.push([ctx, mode]); h.stored = mode; return mode; },
}));

import { GET, PUT } from './route';

const put = (body: unknown) =>
  new Request('http://x/api/account/preferences/inbox-strip', { method: 'PUT', body: JSON.stringify(body) });
const saves = () => h.saved.filter((entry) => (entry as unknown[])[0] !== 'limit');

beforeEach(() => {
  h.stored = null;
  h.saved = [];
  h.limited = false;
});

it('answers null until the member chooses, then their own choice, never cached', async () => {
  let res = await GET();
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(await res.json()).toEqual({ mode: null });
  h.stored = 'unread';
  res = await GET();
  expect(await res.json()).toEqual({ mode: 'unread' });
});

it('saves the session member’s own choice', async () => {
  const res = await PUT(put({ mode: 'mine' }));
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(await res.json()).toEqual({ mode: 'mine' });
  expect(saves()).toEqual([[{ accountId: 'tenant-a', userId: 'user-a', role: 'viewer' }, 'mine']]);
  expect(h.saved).toContainEqual(['limit', 'preferences:inbox-strip:user-a']);
});

it('rejects unknown modes, extra fields and bad bodies', async () => {
  for (const body of [
    { mode: 'everything' }, { mode: 'Unread' }, { mode: null }, { mode: ['recent'] }, { mode: 'recent', user_id: 'user-b' },
    {}, null, 'recent', ['recent'],
  ]) {
    const res = await PUT(put(body));
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_mode', code: 'invalid_mode' });
  }
  expect(saves()).toEqual([]);
});

it('is rate limited per member', async () => {
  h.limited = true;
  expect((await PUT(put({ mode: 'recent' }))).status).toBe(429);
  expect(saves()).toEqual([]);
});
