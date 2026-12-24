import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  member: null as string | null,
  workspace: null as string | null,
  regionCookie: undefined as string | undefined,
  region: null as string | null,
  workspaceRegion: null as string | null,
  limited: false,
  saved: [] as unknown[],
  signedIn: true,
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => {
  const value = name === 'bodhinox_region' ? h.regionCookie : h.cookie;
  return value ? { value } : undefined;
} }) }));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    if (!h.signedIn) throw new Error('no session');
    return { accountId: 'tenant-a', userId: 'user-a', role: 'agent' };
  },
  toErrorResponse: () => Response.json({ error: 'Denied' }, { status: 401 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: !h.limited }),
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/settings/member-preferences', () => ({
  getMemberPreferences: async () => ({ language: h.member, region_format: h.region }),
  saveMemberLocale: async (ctx: unknown, choice: { language?: string | null; region_format?: string | null }) => {
    h.saved.push([ctx, choice]);
    if (choice.language !== undefined) h.member = choice.language;
    if (choice.region_format !== undefined) h.region = choice.region_format;
  },
}));
vi.mock('@/lib/settings/workspace-settings', () => ({ getWorkspaceSettings: async () => ({ name: 'A', default_language: h.workspace, region_format: h.workspaceRegion }) }));

import { GET, PUT } from './route';

const put = (body: unknown) => new Request('http://x/api/account/locale', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  h.cookie = undefined;
  h.member = null;
  h.workspace = null;
  h.saved = [];
  h.signedIn = true;
  h.regionCookie = undefined;
  h.region = null;
  h.workspaceRegion = null;
  h.limited = false;
  delete process.env.REGION_FORMAT_ENABLED;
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
  expect(h.saved).toEqual([[{ accountId: 'tenant-a', userId: 'user-a', role: 'agent' }, { language: 'es' }]]);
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
  expect((await (await GET()).json()).available).toEqual(['en', 'es', 'ko', 'pt', 'hi', 'de']);
  const saved = await PUT(put({ language: 'hi' }));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ language: 'hi', effective: 'hi' });
  expect(saved.headers.get('set-cookie')).toMatch(/bodhinox_locale=hi;/);
  for (const language of ['fr', 'xx']) expect((await PUT(put({ language }))).status, language).toBe(400);
  delete process.env.APP_EXTRA_LOCALES;
});

it('refuses a caller without a session', async () => {
  h.signedIn = false;
  expect((await GET()).status).toBe(401);
  expect((await PUT(put({ language: 'es' }))).status).toBe(401);
  expect(h.saved).toEqual([]);
});

const setCookies = (res: Response) => res.headers.getSetCookie().filter((cookie) => cookie.startsWith('bodhinox_region='));

it('switch on: stores a region and mirrors it into a cookie the browser can read', async () => {
  process.env.REGION_FORMAT_ENABLED = 'true';
  const first = await (await GET()).json();
  expect(first.regions).toHaveLength(15);
  expect(first).toMatchObject({ region_format: null, workspace_region_format: null, effective_region: null, region_changed: false });

  const saved = await PUT(put({ region_format: 'en-IN' }));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ region_format: 'en-IN', effective_region: 'en-IN', region_changed: true });
  expect(h.saved).toEqual([[expect.objectContaining({ accountId: 'tenant-a', userId: 'user-a' }), { region_format: 'en-IN' }]]);
  expect(setCookies(saved)).toEqual([expect.stringMatching(/^bodhinox_region=en-IN;.*SameSite=lax/i)]);
  expect(setCookies(saved)[0]).not.toMatch(/httponly/i);

  h.regionCookie = 'en-IN';
  expect((await (await GET()).json()).region_changed).toBe(false);
  const cleared = await PUT(put({ region_format: null }));
  expect(await cleared.json()).toMatchObject({ region_format: null, effective_region: null, region_changed: true });
  expect(setCookies(cleared)).toEqual([expect.stringMatching(/^bodhinox_region=;.*Max-Age=0/i)]);
});

it('switch on: follows the workspace region without an own choice, and saves both fields in one write', async () => {
  process.env.REGION_FORMAT_ENABLED = 'true';
  h.workspaceRegion = 'de-DE';
  expect(await (await GET()).json()).toMatchObject({ region_format: null, workspace_region_format: 'de-DE', effective_region: 'de-DE' });
  const both = await PUT(put({ language: 'es', region_format: 'en-GB' }));
  expect(await both.json()).toMatchObject({ language: 'es', region_format: 'en-GB', effective_region: 'en-GB' });
  expect(h.saved).toEqual([[expect.anything(), { language: 'es', region_format: 'en-GB' }]]);
});

it('switch on: refuses unknown regions and extra fields, storing nothing', async () => {
  process.env.REGION_FORMAT_ENABLED = 'true';
  for (const region_format of ['xx', 'en_IN', 'EN-in', 5, {}]) {
    const res = await PUT(put({ language: 'es', region_format }));
    expect(res.status, String(region_format)).toBe(400);
    expect((await res.json()).code).toBe('invalid_region');
  }
  expect((await PUT(put({ region_format: 'en-IN', user_id: 'other' }))).status).toBe(400);
  h.limited = true;
  expect((await PUT(put({ region_format: 'en-IN' }))).status).toBe(429);
  h.limited = false;
  h.signedIn = false;
  expect((await PUT(put({ region_format: 'en-IN' }))).status).toBe(401);
  expect(h.saved).toEqual([]);
});

it('switch off: reports no region, refuses one, and clears a cookie left from before', async () => {
  h.region = null; // what getMemberPreferences and getWorkspaceSettings report while off
  const plain = await GET();
  expect(await plain.json()).toMatchObject({ region_format: null, workspace_region_format: null, effective_region: null, region_changed: false, regions: [] });
  expect(setCookies(plain)).toEqual([]);
  h.regionCookie = 'en-IN';
  expect(setCookies(await GET())).toEqual([expect.stringMatching(/^bodhinox_region=;.*Max-Age=0/i)]);
  const refused = await PUT(put({ region_format: 'en-IN' }));
  expect(refused.status).toBe(400);
  expect((await refused.json()).code).toBe('invalid_region');
  expect(h.saved).toEqual([]);
});
