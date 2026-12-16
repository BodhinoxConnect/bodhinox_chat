// GET/POST /api/webchat/widgets (V1.2 website chat, wave 1): the switch answers 404 before the
// session is read; admins and owners only; POST needs Origin + CSRF, is rate-limited and returns only
// fixed fields and codes. The real RLS, grants and plan gates: src/lib/webchat/widgets.integration.test.ts.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WIDGET = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  role: 'admin', rateOk: true, session: vi.fn(), mutation: vi.fn(), resolve: vi.fn(), tenant: vi.fn(),
  list: vi.fn(), create: vi.fn(), entitlements: vi.fn(), rateKeys: [] as string[],
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session,
  resolveSession: h.resolve,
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
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()),
  getEntitlements: h.entitlements,
}));
vi.mock('@/lib/webchat/widgets', async (original) => ({
  ...(await original<typeof import('@/lib/webchat/widgets')>()),
  listWidgets: h.list,
  createWidget: h.create,
}));

import { GET, POST } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { WebchatError } from '@/lib/webchat/widgets';

const summary = { id: WIDGET, name: 'Main', public_key: 'wk_abcdefghijklmnopqrstuvwx', enabled: true, allowed_domains: ['example.com'],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z' };
const detail = { ...summary, settings: {}, appearance: {}, display_rules: {}, prechat_form: {} };
const get = () => GET(new Request('http://localhost/api/webchat/widgets'));
const post = (body: unknown) => POST(new Request('http://localhost/api/webchat/widgets', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://app.example.com');
  h.role = 'admin';
  h.rateOk = true;
  h.rateKeys = [];
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
  h.list.mockResolvedValue([summary]);
  h.create.mockResolvedValue(detail);
  h.entitlements.mockResolvedValue({ planId: 'pro', planName: 'Growth', features: {}, limits: { web_widgets: 3 }, overridden: { features: [], limits: [] } });
});
afterEach(() => vi.unstubAllEnvs());

describe('switch off', () => {
  it.each([undefined, '', '1', 'TRUE'])('answers 404 on GET and POST without reading the session (WEBCHAT_ENABLED=%s)', async (value) => {
    vi.stubEnv('WEBCHAT_ENABLED', value as string);
    for (const res of [await get(), await post({ name: 'x' })]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.json()).toEqual({ error: 'Not found' });
    }
    expect(h.session).not.toHaveBeenCalled();
    expect(h.tenant).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe('GET /api/webchat/widgets', () => {
  it('lists the workspace widgets with the plan limit and embed origin for admins and owners', async () => {
    for (const role of ['admin', 'owner']) {
      h.role = role;
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.json()).toEqual({ widgets: [summary], limit: 3, unbranded: false, embedOrigin: 'https://app.example.com' });
      expect(h.tenant).toHaveBeenLastCalledWith({ accountId: ACCOUNT, userId: USER, role });
      expect(h.list).toHaveBeenLastCalledWith({ tx: true }, ACCOUNT);
    }
    expect(h.mutation).not.toHaveBeenCalled();
  });

  it.each(['viewer', 'agent'])('refuses a %s with 403', async (role) => {
    h.role = role;
    const res = await get();
    expect(res.status).toBe(403);
    expect(h.tenant).not.toHaveBeenCalled();
  });

  it('answers 401 without a session', async () => {
    h.session.mockRejectedValue(new UnauthorizedError());
    expect((await get()).status).toBe(401);
  });
});

describe('POST /api/webchat/widgets', () => {
  it('creates a widget for an admin: CSRF checked, rate-limited per user, 201 with the fixed fields', async () => {
    const res = await post({ name: '  Main  ', allowed_domains: ['Example.com'] });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ widget: detail });
    expect(h.mutation).toHaveBeenCalledTimes(1);
    expect(h.rateKeys).toEqual([`webchat:create:${USER}`]);
    expect(h.create).toHaveBeenCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, { name: 'Main', allowed_domains: ['example.com'] });
  });

  it('returns a rejected Origin/CSRF check as 403 before any write', async () => {
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const res = await post({ name: 'Main' });
    expect(res.status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.tenant).not.toHaveBeenCalled();
  });

  it.each(['viewer', 'agent'])('refuses a %s with 403 before any write', async (role) => {
    h.role = role;
    expect((await post({ name: 'Main' })).status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.rateKeys).toEqual([]);
  });

  it('answers 429 when rate-limited', async () => {
    h.rateOk = false;
    expect((await post({ name: 'Main' })).status).toBe(429);
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each([
    ['bad JSON', '{nope', 'invalid_request'],
    ['no body', '', 'invalid_request'],
    ['an array', [], 'invalid_request'],
    ['unknown keys', { name: 'Main', public_key: 'wk_x' }, 'invalid_request'],
    ['no name', { allowed_domains: [] }, 'invalid_request'],
    ['a blank name', { name: '   ' }, 'invalid_request'],
    ['a name over 80 characters', { name: 'x'.repeat(81) }, 'invalid_request'],
    ['a name with a NUL byte', { name: 'Ma\u0000in' }, 'invalid_request'],
    ['a name with a newline', { name: 'Ma\nin' }, 'invalid_request'],
    ['a scheme in a domain', { name: 'Main', allowed_domains: ['https://example.com'] }, 'invalid_domain'],
    ['an IP', { name: 'Main', allowed_domains: ['10.0.0.1'] }, 'invalid_domain'],
    ['21 domains', { name: 'Main', allowed_domains: Array.from({ length: 21 }, (_, i) => `s${i}.example.com`) }, 'invalid_domain'],
  ])('refuses %s with 400 and a fixed code', async (_label, body, code) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: code });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('refuses a body over 16 KB', async () => {
    const res = await post(JSON.stringify({ name: 'Main', pad: 'x'.repeat(17_000) }));
    expect(res.status).toBe(400);
  });

  it('maps plan and name refusals to fixed codes', async () => {
    h.create.mockRejectedValueOnce(new PlanLimitError('The Growth plan does not include Website chat.'));
    let res = await post({ name: 'Main' });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'plan_limit' });
    h.create.mockRejectedValueOnce(new WebchatError('duplicate_name'));
    res = await post({ name: 'Main' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'duplicate_name' });
  });

  it('hides unexpected failures behind a 500', async () => {
    h.create.mockRejectedValueOnce(new Error('connection reset with secret detail'));
    const res = await post({ name: 'Main' });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });

  it('sits behind the proxy’s CSRF check for cookie sessions', async () => {
    h.resolve.mockResolvedValue({ userId: USER, accountId: ACCOUNT, role: 'admin', sessionId: 's' });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(new NextRequest('https://crm.test/api/webchat/widgets', {
      method: 'POST', headers: { cookie: 'bnx_access=jwt' }, body: '{}',
    }));
    expect(response.status).toBe(403);
    expect(h.mutation).toHaveBeenCalled();
  });
});
