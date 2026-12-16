import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  member: null as string | null,
  workspace: null as string | null,
  saved: [] as unknown[],
  signedIn: true,
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => (h.cookie ? { value: h.cookie } : undefined) }) }));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    if (!h.signedIn) throw new Error('no session');
    return { accountId: 'tenant-a', userId: 'user-a', role: 'agent' };
  },
  toErrorResponse: () => Response.json({ error: 'Denied' }, { status: 401 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/settings/member-preferences', () => ({
  getMemberPreferences: async () => ({ language: h.member }),
  saveMemberLanguage: async (ctx: unknown, language: string | null) => { h.saved.push([ctx, language]); h.member = language; return { language }; },
}));
vi.mock('@/lib/settings/workspace-settings', () => ({ getWorkspaceSettings: async () => ({ name: 'A', default_language: h.workspace }) }));

import { GET, PUT } from './route';

const put = (body: unknown) => new Request('http://x/api/account/locale', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  h.cookie = undefined;
  h.member = null;
  h.workspace = null;
  h.saved = [];
  h.signedIn = true;
  delete process.env.APP_EXTRA_LOCALES;
  delete process.env.NEXT_PUBLIC_APP_LOCALE;
});

it('uses the member’s language, else the workspace default, and mirrors it into the cookie', async () => {
  h.workspace = 'ko';
  let res = await GET();
  expect(await res.json()).toMatchObject({ language: null, workspace_language: 'ko', effective: 'ko', changed: true });
  expect(res.headers.get('set-cookie')).toMatch(/bodhinox_locale=ko;.*HttpOnly/i);
  h.member = 'pt';
  h.cookie = 'pt';
  res = await GET();
  expect(await res.json()).toMatchObject({ effective: 'pt', changed: false });
});

it('stores only the session member’s own choice', async () => {
  const res = await PUT(put({ language: 'es' }));
  expect(res.status).toBe(200);
  expect(h.saved).toEqual([[{ accountId: 'tenant-a', userId: 'user-a', role: 'agent' }, 'es']]);
  expect((await res.json()).effective).toBe('es');
});

it('rejects unknown languages and extra fields', async () => {
  for (const body of [{ language: 'fr' }, { language: 'es', user_id: 'other' }, {}, null])
    expect((await PUT(put(body))).status, JSON.stringify(body)).toBe(400);
  expect(h.saved).toEqual([]);
});

it('offers and stores Hindi only while APP_EXTRA_LOCALES lists it', async () => {
  expect((await (await GET()).json()).available).toEqual(['en', 'es', 'ko', 'pt']);
  const refused = await PUT(put({ language: 'hi' }));
  expect(refused.status).toBe(400);
  expect((await refused.json()).code).toBe('invalid_language');
  expect(h.saved).toEqual([]);

  process.env.APP_EXTRA_LOCALES = 'hi,de';
  expect((await (await GET()).json()).available).toEqual(['en', 'es', 'ko', 'pt', 'hi']);
  const saved = await PUT(put({ language: 'hi' }));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ language: 'hi', effective: 'hi' });
  expect(saved.headers.get('set-cookie')).toMatch(/bodhinox_locale=hi;/);
  for (const language of ['de', 'xx']) expect((await PUT(put({ language }))).status, language).toBe(400);
  delete process.env.APP_EXTRA_LOCALES;
});

it('refuses a caller without a session', async () => {
  h.signedIn = false;
  expect((await GET()).status).toBe(401);
  expect((await PUT(put({ language: 'es' }))).status).toBe(401);
  expect(h.saved).toEqual([]);
});
