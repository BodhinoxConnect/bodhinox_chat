import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', limited: false, save: vi.fn(), revalidate: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async () => {
    if (h.role !== 'admin') { const { ForbiddenError } = await import('@/lib/auth/errors'); throw new ForbiddenError(); }
    return { accountId: ACCOUNT, userId: USER, role: h.role };
  },
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: !h.limited }), rateLimitResponse: () => Response.json({}, { status: 429 }),
}));
vi.mock('@/lib/commerce/shop-branding', () => ({ saveShopBranding: h.save }));
vi.mock('@/lib/commerce/shop-cache', () => ({ revalidateShop: h.revalidate }));

import { PlanLimitError } from '@/lib/billing/entitlements';
import { StoreError } from '@/lib/commerce/store-settings';
import { PUT } from './route';

const put = (body: unknown) => PUT(new Request('http://localhost/api/commerce/store-site/branding', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }));

beforeEach(() => {
  vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', 'true');
  h.role = 'admin'; h.limited = false; h.revalidate.mockReset();
  h.save.mockReset().mockResolvedValue({ hidden: true, allowed: true });
});
afterEach(() => vi.unstubAllEnvs());

describe('PUT /api/commerce/store-site/branding', () => {
  it('saves for an admin and refreshes the shop pages', async () => {
    const res = await put({ hideBranding: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ branding: { hidden: true, allowed: true } });
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER, role: 'admin' }), true);
    expect(h.revalidate).toHaveBeenCalledWith(ACCOUNT);
  });

  it('is 404 while the switch is off', async () => {
    vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', '1');
    expect((await put({ hideBranding: true })).status).toBe(404);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('refuses an agent, a rate-limited admin and anything but a boolean', async () => {
    for (const body of [{ hideBranding: 'true' }, { hideBranding: 1 }, {}, null, [true], 'not json']) expect((await put(body)).status).toBe(400);
    h.limited = true;
    expect((await put({ hideBranding: true })).status).toBe(429);
    h.role = 'agent';
    expect((await put({ hideBranding: true })).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('passes on the plan refusal and "not set up", without refreshing anything', async () => {
    h.save.mockRejectedValueOnce(new PlanLimitError('not included'));
    expect((await put({ hideBranding: true })).status).toBe(402);
    h.save.mockRejectedValueOnce(new StoreError('shop_not_set_up'));
    const res = await put({ hideBranding: true });
    expect([res.status, (await res.json()).code]).toEqual([409, 'shop_not_set_up']);
    expect(h.revalidate).not.toHaveBeenCalled();
  });
});
