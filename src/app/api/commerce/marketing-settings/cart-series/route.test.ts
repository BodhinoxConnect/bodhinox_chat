import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', limited: false, save: vi.fn(), tenant: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }) }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.maybeSingle = async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null });
      return b;
    },
  }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: !h.limited, limit: 1, remaining: 0, reset: Date.now() + 1000 }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tenant }));
vi.mock('@/lib/commerce/marketing-settings', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/marketing-settings')>()), saveCartSeries: h.save,
}));

import { GET, PUT } from './route';

const steps = [{ delay_minutes: null, template_name: 'cart', language: 'en', coupon: null }];
const view = { enabled: true, first_delay_minutes: 60, steps, stats: [] };
const put = (body: unknown) => PUT(new Request('http://localhost/api/commerce/marketing-settings/cart-series', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { role: 'admin', limited: false });
  h.save.mockResolvedValue(view);
  h.tenant.mockResolvedValue(view);
  vi.stubEnv('CART_REMINDER_SERIES_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/commerce/marketing-settings/cart-series', () => {
  it('says it is off without reading anything, and refuses to save', async () => {
    vi.stubEnv('CART_REMINDER_SERIES_ENABLED', '');
    const res = await GET();
    expect([res.status, await res.json()]).toEqual([200, { enabled: false, first_delay_minutes: null, steps: null, stats: null }]);
    expect(h.tenant).not.toHaveBeenCalled();
    const refused = await put({ steps });
    expect([refused.status, (await refused.json()).code]).toEqual([404, 'not_found']);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('lets agents read, never cached, and only admins write', async () => {
    h.role = 'agent';
    const res = await GET();
    expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([200, 'private, no-store', view]);
    expect((await put({ steps })).status).toBe(403);
    h.role = 'viewer';
    expect((await GET()).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves parsed steps, names a bad field, and is rate limited', async () => {
    expect(await (await put({ steps })).json()).toEqual(view);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, steps);
    const bad = await put({ steps: [{ ...steps[0], delay_minutes: 5 }] });
    expect([bad.status, await bad.json()]).toEqual([400, expect.objectContaining({ code: 'invalid', field: 'steps.0.delay_minutes' })]);
    h.limited = true;
    expect((await put({ steps })).status).toBe(429);
    expect(h.save).toHaveBeenCalledTimes(1);
  });
});
