import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.4-e route guards with the real settings helpers over an in-memory row (RLS and audit rows are covered on
// PostgreSQL in src/lib/whatsapp/marketing-route.integration.test.ts).

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ID = '33333333-3333-4333-8333-333333333333';
const USER = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({
  role: 'admin', csrfOk: true, rateOk: true, found: true,
  number: {} as Record<string, unknown>,
  audits: 0,
  status: null as string | null,
}));

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account');
  const { ForbiddenError } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  const ctx = () => ({ accountId: ACCOUNT, userId: USER, role: h.role, db: {}, account: { id: ACCOUNT, name: 'A' } });
  return {
    toErrorResponse: actual.toErrorResponse,
    getCurrentAccount: async () => ctx(),
    requireRole: async (min: string) => {
      const rank: Record<string, number> = { viewer: 0, agent: 1, admin: 2, owner: 3 };
      if (rank[h.role] < rank[min]) throw new ForbiddenError('Insufficient workspace role');
      return ctx();
    },
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { AuthError } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  return {
    requireSession: async () => ({ userId: USER, accountId: ACCOUNT }),
    assertMutation: async () => { if (!h.csrfOk) throw new AuthError('Invalid request origin', 403); },
  };
});
vi.mock('@/lib/rate-limit', async () => ({
  ...(await vi.importActual<object>('@/lib/rate-limit')),
  checkRateLimit: async () => ({ success: h.rateOk, limit: 1, remaining: 0, reset: Date.now() + 1000 }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({
    $executeRaw: async () => { h.audits += 1; return 1; },
    whatsapp_config: { updateMany: async ({ data }: { data: Record<string, unknown> }) => { Object.assign(h.number, data); return { count: 1 }; } },
  }),
}));
vi.mock('@/lib/whatsapp/numbers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp/numbers')>('@/lib/whatsapp/numbers');
  return { ...actual, getNumberConfig: async () => { if (!h.found) throw new actual.NoNumberError('not_found'); return h.number; } };
});
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'PLAIN-TOKEN' }));
vi.mock('@/lib/whatsapp/health-sync', () => ({ fetchMarketingOnboardingStatus: async () => h.status }));

import { GET, POST, PUT } from './route';

const params = { params: Promise.resolve({ id: ID }) };
const url = `http://localhost/api/whatsapp/numbers/${ID}/marketing-route`;
const get = () => GET(new Request(url), params);
const put = (body: unknown) => PUT(new Request(url, { method: 'PUT', body: JSON.stringify(body) }), params);
const post = () => POST(new Request(url, { method: 'POST' }), params);

beforeEach(() => {
  vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
  Object.assign(h, { role: 'admin', csrfOk: true, rateOk: true, found: true, audits: 0, status: 'ONBOARDED' });
  h.number = {
    id: ID, phone_number_id: '1000000001', waba_id: '2000', status: 'connected', access_token: 'enc-secret', marketing_api_enabled: false,
    marketing_activity_sharing: false, marketing_api_status: null, marketing_api_status_at: null, marketing_api_refused_at: null, marketing_api_refused_code: null,
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('marketing route settings', () => {
  it('answers 404 to every method while the switch is off', async () => {
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', '');
    for (const res of [await get(), await put({ enabled: true }), await post()]) expect(res.status).toBe(404);
    expect(h.number.marketing_api_enabled).toBe(false);
  });

  it('GET works for an agent and never returns a token', async () => {
    h.role = 'agent';
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ marketing_route: {
      enabled: false, activity_sharing: false, status: null, status_checked_at: null, refused_at: null, refused_code: null, active: false,
    } });
    expect(text).not.toMatch(/access_token|enc-secret|PLAIN-TOKEN/);
  });

  it('an agent cannot change or check it', async () => {
    h.role = 'agent';
    expect((await put({ enabled: true })).status).toBe(403);
    expect((await post()).status).toBe(403);
    expect(h.audits).toBe(0);
  });

  it('refuses a request without a valid origin or CSRF token, and over the rate limit', async () => {
    h.csrfOk = false;
    expect((await put({ enabled: true })).status).toBe(403);
    expect((await post()).status).toBe(403);
    Object.assign(h, { csrfOk: true, rateOk: false });
    expect((await put({ enabled: true })).status).toBe(429);
    expect(h.number.marketing_api_enabled).toBe(false);
  });

  it.each([[{}], [null], [{ enabled: 'yes' }], [{ enabled: true, marketing_api_status: 'ONBOARDED' }]])('refuses the body %j', async (body) => {
    expect((await put(body)).status).toBe(400);
    expect(h.audits).toBe(0);
  });

  it('saves the choice, and Check stores the state', async () => {
    expect((await (await put({ enabled: true })).json()).marketing_route).toMatchObject({ enabled: true, activity_sharing: false, active: false });
    const text = await (await post()).text();
    expect(JSON.parse(text).marketing_route).toMatchObject({ status: 'ONBOARDED', active: true });
    expect(text).not.toMatch(/enc-secret|PLAIN-TOKEN/);
    h.status = null;
    expect((await post()).status).toBe(502);
  });

  it('another workspace\'s number is 404 and a disconnected one 409', async () => {
    h.found = false;
    for (const res of [await get(), await put({ enabled: true }), await post()]) expect(res.status).toBe(404);
    h.found = true;
    h.number.status = 'disconnected';
    h.number.access_token = '';
    expect((await put({ enabled: true })).status).toBe(409);
  });
});
