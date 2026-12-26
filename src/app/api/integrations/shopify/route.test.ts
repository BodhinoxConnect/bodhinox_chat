import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ token: vi.fn(), revoke: vi.fn(), stop: vi.fn(), store: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/account', async (orig) => ({
  ...(await orig<object>()),
  requireRole: async () => ({ accountId: '11111111-1111-4111-8111-111111111111', userId: 'u1', role: 'admin' }),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/rate-limit', async (orig) => ({ ...(await orig<object>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/integrations/shopify/config', async (orig) => ({ ...(await orig<object>()), shopifyConfig: () => ({ apiKey: 'k', apiSecret: 's', scopes: [] }) }));
vi.mock('@/lib/integrations/shopify/admin-api', async (orig) => ({ ...(await orig<object>()), revokeAccess: h.revoke }));
vi.mock('@/lib/integrations/shopify/store', async (orig) => ({
  ...(await orig<object>()), loadShopifyToken: h.token, stopShopifyStore: h.stop, getShopifyStore: async () => h.store,
}));

import { ShopifyTokenUnavailableError } from '@/lib/integrations/shopify/store';
import { DELETE } from './route';

const row = (over: Record<string, unknown> = {}) => ({ shop_domain: 'demo.myshopify.com', scopes: 'read_orders', installed_at: new Date(0), uninstalled_at: null,
  marketing_opt_in_only: true, reconnect_required_at: null, ...over });
beforeEach(() => {
  vi.resetAllMocks();
  h.revoke.mockResolvedValue('ok');
  h.store = row();
});

describe('DELETE /api/integrations/shopify', () => {
  it('uninstalls the app with a working token, then stops the store', async () => {
    h.token.mockResolvedValue({ shop: 'demo.myshopify.com', accessToken: 'test-access' });
    const res = await DELETE();
    expect(res.status).toBe(200);
    expect(h.revoke).toHaveBeenCalledWith({ shop: 'demo.myshopify.com', accessToken: 'test-access' });
    expect(h.stop).toHaveBeenCalledTimes(1);
    const text = await res.text();
    expect(text).not.toContain('test-access');
    expect(JSON.parse(text).app_left).toBe(false);
  });

  it('still disconnects a store whose access was refused for good', async () => {
    h.token.mockResolvedValue(null);
    h.store = row({ reconnect_required_at: new Date(1) });
    expect((await DELETE()).status).toBe(200);
    expect([h.revoke.mock.calls.length, h.stop.mock.calls.length]).toEqual([0, 1]);
  });

  it('finishes here after a clear refusal by Shopify and says that the app may be left there', async () => {
    h.token.mockRejectedValueOnce(new ShopifyTokenUnavailableError(true));
    let res = await DELETE();
    expect([res.status, (await res.json()).app_left, h.revoke.mock.calls.length, h.stop.mock.calls.length]).toEqual([200, true, 0, 1]);
    h.token.mockResolvedValue({ shop: 'demo.myshopify.com', accessToken: 'test-access' });
    for (const answer of ['closed', 'gone']) {
      h.revoke.mockResolvedValueOnce(answer);
      res = await DELETE();
      expect([res.status, (await res.json()).app_left]).toEqual([200, true]);
    }
    // No clear answer, which includes a refusal of our own address: still connected.
    h.stop.mockClear();
    h.revoke.mockResolvedValueOnce('unclear');
    expect((await DELETE()).status).toBe(502);
    expect(h.stop).not.toHaveBeenCalled();
  });

  it('keeps the store connected when its access could not be renewed just now, and answers 404 without a store', async () => {
    h.token.mockRejectedValueOnce(new ShopifyTokenUnavailableError());
    expect((await DELETE()).status).toBe(502);
    h.token.mockResolvedValue(null);
    for (const store of [null, row({ uninstalled_at: new Date(1) })]) {
      h.store = store;
      expect((await DELETE()).status).toBe(404);
    }
    expect(h.stop).not.toHaveBeenCalled();
  });
});
