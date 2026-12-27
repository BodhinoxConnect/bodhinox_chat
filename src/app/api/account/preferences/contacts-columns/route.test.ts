import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ stored: null as string[] | null, saved: [] as unknown[], limited: false }));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({ accountId: 'tenant-a', userId: 'user-a', role: 'viewer' }),
  toErrorResponse: () => Response.json({ error: 'Denied' }, { status: 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: !h.limited }),
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/settings/member-preferences', () => ({
  getContactColumns: async () => h.stored,
  saveContactColumns: async (ctx: unknown, columns: string[]) => { h.saved.push([ctx, columns]); h.stored = columns; return columns; },
}));

import { GET, PUT } from './route';

const put = (body: unknown) =>
  new Request('http://x/api/account/preferences/contacts-columns', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  h.stored = null;
  h.saved = [];
  h.limited = false;
  vi.stubEnv('CONTACT_TOOLS_ENABLED', '');
});
afterEach(() => vi.unstubAllEnvs());

it('says that the contact table tools are on, and nothing about them while they are off', async () => {
  for (const value of ['', 'false', 'TRUE', '1']) {
    vi.stubEnv('CONTACT_TOOLS_ENABLED', value);
    expect(await (await GET()).json(), value).toEqual({ columns: null });
  }
  vi.stubEnv('CONTACT_TOOLS_ENABLED', 'true');
  expect(await (await GET()).json()).toEqual({ columns: null, contact_tools: true });
});

it('answers null until the member chooses, then their own choice', async () => {
  let res = await GET();
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(await res.json()).toEqual({ columns: null });
  h.stored = ['tags', 'email'];
  res = await GET();
  expect(await res.json()).toEqual({ columns: ['tags', 'email'] });
});

it('saves the session member’s own choice in table order', async () => {
  const res = await PUT(put({ columns: ['email', 'channels'] }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ columns: ['channels', 'email'] });
  expect(h.saved).toEqual([[{ accountId: 'tenant-a', userId: 'user-a', role: 'viewer' }, ['channels', 'email']]]);
});

it('rejects unknown columns, duplicates, extra fields and bad bodies', async () => {
  for (const body of [
    { columns: ['phone'] }, { columns: ['tags', 'tags'] }, { columns: 'tags' }, { columns: ['tags'], user_id: 'user-b' },
    {}, null, ['tags'],
  ]) {
    const res = await PUT(put(body));
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_columns', code: 'invalid_columns' });
  }
  expect(h.saved).toEqual([]);
});

it('is rate limited per member', async () => {
  h.limited = true;
  expect((await PUT(put({ columns: [] }))).status).toBe(429);
  expect(h.saved).toEqual([]);
});
