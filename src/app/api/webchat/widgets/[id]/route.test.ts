// GET/PATCH/DELETE /api/webchat/widgets/[id] (V1.2 website chat, wave 1): switch off = 404 before the
// session; admins and owners only; writes need Origin + CSRF and are rate-limited; a malformed id is
// 404; errors are fixed codes. The real tenancy and RLS: src/lib/webchat/widgets.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WIDGET = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  role: 'admin', rateOk: true, session: vi.fn(), mutation: vi.fn(), tenant: vi.fn(),
  get: vi.fn(), update: vi.fn(), remove: vi.fn(), rateKeys: [] as string[],
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session,
  resolveSession: async () => null,
  resolveEnrollmentSession: async () => null,
  assertMutation: h.mutation,
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async (key: string) => { h.rateKeys.push(key); return { success: h.rateOk, limit: 30, remaining: 0, reset: Date.now() + 1000 }; },
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => { h.tenant(ctx); return fn({ tx: true }); },
}));
vi.mock('@/lib/webchat/widgets', async (original) => ({
  ...(await original<typeof import('@/lib/webchat/widgets')>()),
  getWidget: h.get,
  updateWidget: h.update,
  deleteWidget: h.remove,
}));

import { DELETE, GET, PATCH } from './route';
import { ForbiddenError } from '@/lib/auth/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { WebchatError } from '@/lib/webchat/widgets';
import { DEFAULT_DISPLAY_RULES } from '@/lib/webchat/display-rules';

const detail = { id: WIDGET, name: 'Main', public_key: 'wk_abcdefghijklmnopqrstuvwx', enabled: true, allowed_domains: [],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z', settings: {}, appearance: {}, display_rules: {}, prechat_form: {} };
const url = (id: string) => `http://localhost/api/webchat/widgets/${id}`;
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (id = WIDGET) => GET(new Request(url(id)), params(id));
const patch = (body: unknown, id = WIDGET) => PATCH(new Request(url(id), {
  method: 'PATCH', body: typeof body === 'string' ? body : JSON.stringify(body) }), params(id));
const del = (id = WIDGET) => DELETE(new Request(url(id), { method: 'DELETE' }), params(id));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  h.role = 'admin';
  h.rateOk = true;
  h.rateKeys = [];
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.mutation.mockResolvedValue(undefined);
  h.get.mockResolvedValue(detail);
  h.update.mockResolvedValue({ ...detail, enabled: false });
  h.remove.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('switch off', () => {
  it('answers 404 on GET, PATCH and DELETE without reading the session or writing', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    for (const res of [await get(), await patch({ enabled: false }), await del()]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not found' });
    }
    expect(h.session).not.toHaveBeenCalled();
    expect(h.tenant).not.toHaveBeenCalled();
    for (const fn of [h.get, h.update, h.remove]) expect(fn).not.toHaveBeenCalled();
  });
});

describe('roles and CSRF', () => {
  it.each(['viewer', 'agent'])('refuses a %s with 403 on every method', async (role) => {
    h.role = role;
    for (const res of [await get(), await patch({ enabled: false }), await del()]) expect(res.status).toBe(403);
    expect(h.tenant).not.toHaveBeenCalled();
  });

  it('checks Origin + CSRF on PATCH and DELETE (not GET) and refuses before any write', async () => {
    await get();
    expect(h.mutation).not.toHaveBeenCalled();
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await patch({ enabled: false })).status).toBe(403);
    expect((await del()).status).toBe(403);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('answers 429 when rate-limited', async () => {
    h.rateOk = false;
    expect((await patch({ enabled: false })).status).toBe(429);
    expect((await del()).status).toBe(429);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });
});

describe('GET /api/webchat/widgets/[id]', () => {
  it('returns the widget detail, private and uncached', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ widget: detail });
    expect(h.get).toHaveBeenCalledWith({ tx: true }, ACCOUNT, WIDGET);
  });

  it('answers 404 for a malformed id without a query, and for another workspace’s id', async () => {
    for (const id of ['nope', '1', `${WIDGET}x`]) {
      const res = await get(id);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect(h.get).not.toHaveBeenCalled();
    h.get.mockRejectedValueOnce(new WebchatError('not_found'));
    expect((await get()).status).toBe(404);
  });
});

describe('PATCH /api/webchat/widgets/[id]', () => {
  it('passes the visitor uploads setting on as a boolean (v1.2-w3)', async () => {
    expect((await patch({ visitor_uploads: true })).status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET, { visitor_uploads: true });
  });

  it('passes the whole display rules on, normalised (v1.2-w7)', async () => {
    const display_rules = { ...DEFAULT_DISPLAY_RULES, pages: { mode: 'only', patterns: ['https://shop.example.com/pricing/'] } };
    expect((await patch({ display_rules })).status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET,
      { display_rules: { ...DEFAULT_DISPLAY_RULES, pages: { mode: 'only', patterns: ['/pricing'] } } });
  });

  it('updates and returns the widget', async () => {
    const res = await patch({ enabled: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ widget: { ...detail, enabled: false } });
    expect(h.update).toHaveBeenCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET, { enabled: false });
    expect(h.rateKeys).toEqual([`webchat:update:${USER}`]);
  });

  it.each([
    ['bad JSON', '{', 'invalid_request'],
    ['an empty patch', {}, 'invalid_request'],
    ['unknown keys', { public_key: 'wk_x' }, 'invalid_request'],
    ['a non-boolean enabled', { enabled: 'yes' }, 'invalid_request'],
    ['a non-boolean visitor_uploads', { visitor_uploads: 'true' }, 'invalid_request'],
    ['part of the display rules', { display_rules: { devices: 'mobile' } }, 'invalid_request'],
    ['a bad page pattern', { display_rules: { ...DEFAULT_DISPLAY_RULES, pages: { mode: 'only', patterns: ['pricing'] } } }, 'invalid_request'],
    ['patterns too large to store', { display_rules: { ...DEFAULT_DISPLAY_RULES, pages: { mode: 'only',
      patterns: Array.from({ length: 30 }, (_, i) => `/${i}${'가'.repeat(190)}`) } } }, 'invalid_request'],
    ['a long name', { name: 'x'.repeat(81) }, 'invalid_request'],
    ['a path in a domain', { allowed_domains: ['example.com/shop'] }, 'invalid_domain'],
  ])('refuses %s with 400', async (_label, body, code) => {
    const res = await patch(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: code });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed id and maps plan and name refusals', async () => {
    expect((await patch({ enabled: false }, 'nope')).status).toBe(404);
    h.update.mockRejectedValueOnce(new PlanLimitError('no'));
    let res = await patch({ name: 'New' });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'plan_limit' });
    h.update.mockRejectedValueOnce(new WebchatError('duplicate_name'));
    res = await patch({ name: 'New' });
    expect(res.status).toBe(409);
  });
});

describe('DELETE /api/webchat/widgets/[id]', () => {
  it('soft-deletes and answers { ok: true }', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.remove).toHaveBeenCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET);
  });

  it('answers 404 for a malformed or unknown id', async () => {
    expect((await del('nope')).status).toBe(404);
    expect(h.remove).not.toHaveBeenCalled();
    h.remove.mockRejectedValueOnce(new WebchatError('not_found'));
    expect((await del()).status).toBe(404);
  });
});

describe('AI replies (v1.5-i)', () => {
  it('while WEBCHAT_AI_ENABLED is off: no ai_available, and both AI fields are refused before any write', async () => {
    expect(await (await get()).json()).toEqual({ widget: detail });
    for (const body of [{ ai_replies: true }, { ai_daily_cap: 50 }]) {
      const res = await patch(body);
      expect(res.status).toBe(400);
    }
    expect(h.update).not.toHaveBeenCalled();
  });

  it('while on: shows ai_available and passes the switch and a 1..5000 daily cap on', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    expect(await (await get()).json()).toEqual({ widget: { ...detail, ai_available: true } });
    expect((await patch({ ai_replies: true, ai_daily_cap: 50 })).status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET, { ai_replies: true, ai_daily_cap: 50 });
    for (const body of [{ ai_replies: 'yes' }, { ai_daily_cap: 0 }, { ai_daily_cap: 5001 }, { ai_daily_cap: 1.5 }]) {
      expect((await patch(body)).status).toBe(400);
    }
    expect(h.update).toHaveBeenCalledTimes(1);
  });
});

describe('AI name and avatar (v1.5-j)', () => {
  const AVATAR = '88888888-8888-4888-8888-888888888888';

  it('refuses both fields while WEBCHAT_AI_ENABLED is off, before any write', async () => {
    for (const body of [{ ai_display_name: 'Maya' }, { ai_avatar: AVATAR }, { ai_display_name: null }]) expect((await patch(body)).status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('while on: passes a trimmed name and a lower-case avatar on, clears with null or an empty name, refuses bad values', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    expect((await patch({ ai_display_name: '  Maya ', ai_avatar: AVATAR.toUpperCase() })).status).toBe(200);
    expect(h.update).toHaveBeenLastCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET, { ai_display_name: 'Maya', ai_avatar: AVATAR });
    expect((await patch({ ai_display_name: '  ', ai_avatar: null })).status).toBe(200);
    expect(h.update).toHaveBeenLastCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET, { ai_display_name: null, ai_avatar: null });
    for (const body of [{ ai_display_name: 'x'.repeat(41) }, { ai_display_name: 'a\u0007b' }, { ai_display_name: 'a\nb' }, { ai_display_name: 7 },
      { ai_avatar: 'not-a-uuid' }, { ai_avatar: 7 }]) {
      expect((await patch(body)).status).toBe(400);
    }
    expect(h.update).toHaveBeenCalledTimes(2);
  });

  it('maps a picture that is not a library image to invalid_image', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    h.update.mockRejectedValueOnce(new WebchatError('invalid_image'));
    const res = await patch({ ai_avatar: AVATAR });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_image' });
  });
});
