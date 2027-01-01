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
vi.mock('@/lib/commerce/product-pick-message', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/product-pick-message')>()), savePickSettings: h.save,
}));

import { GET, PUT } from './route';

const input = { enabled: true, gap_days: 30, template: { name: 'pp', language: 'en' } };
const view = { available: true, ...input, template_usable: true, shop_open: true, stats: [] };
const put = (body: unknown) => PUT(new Request('http://localhost/api/commerce/marketing-settings/product-picks', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

beforeEach(() => {
  Object.assign(h, { role: 'admin', limited: false });
  h.save.mockReset().mockResolvedValue(view);
  h.tenant.mockReset().mockResolvedValue(view);
  vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/commerce/marketing-settings/product-picks', () => {
  it('says it is off without reading anything, and refuses to save', async () => {
    vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
    const res = await GET();
    expect([res.status, await res.json()]).toEqual([200, { available: false }]);
    expect(h.tenant).not.toHaveBeenCalled();
    expect((await put(input)).status).toBe(404);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('lets agents read, never cached, and only admins write', async () => {
    h.role = 'agent';
    const res = await GET();
    expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([200, 'private, no-store', view]);
    expect((await put(input)).status).toBe(403);
    h.role = 'viewer';
    expect((await GET()).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves parsed settings, names a bad field, and is rate limited', async () => {
    expect(await (await put(input)).json()).toEqual(view);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, input);
    for (const [body, field] of [[{ ...input, gap_days: 6 }, 'gap_days'], [{ ...input, gap_days: 181 }, 'gap_days'], [{ ...input, template: null }, 'template'], [{}, 'enabled']] as const) {
      const bad = await put(body);
      expect([bad.status, await bad.json()]).toEqual([400, expect.objectContaining({ code: 'invalid', field })]);
    }
    h.limited = true;
    expect((await put(input)).status).toBe(429);
    expect(h.save).toHaveBeenCalledTimes(1);
  });
});
