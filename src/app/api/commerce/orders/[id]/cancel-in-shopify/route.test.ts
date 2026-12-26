// Who may ask, and what the browser gets. The rules themselves run on PostgreSQL in lib/integrations/shopify/order-cancel.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', cancel: vi.fn(async (): Promise<string> => 'requested') }));
vi.mock('@/lib/auth/account', async (original) => {
  const { hasMinRole } = await vi.importActual<typeof import('@/lib/auth/roles')>('@/lib/auth/roles');
  const { ForbiddenError } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  return {
    ...(await original<object>()),
    requireRole: async (min: 'admin') => {
      if (!hasMinRole(h.role as 'admin', min)) throw new ForbiddenError('role');
      return { accountId: 'a', userId: 'u', role: h.role };
    },
  };
});
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/integrations/shopify/order-cancel', async (original) => ({ ...(await original<object>()), requestShopifyCancel: h.cancel }));

import { ShopifyCancelError } from '@/lib/integrations/shopify/order-cancel';
import { POST } from './route';

const post = async (body: unknown = {}) => {
  const res = await POST(new Request('https://app.example.test/x', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'order-1' }) });
  return { status: res.status, body: await res.json() };
};
beforeEach(() => { h.role = 'admin'; h.cancel.mockClear(); });

describe('POST /api/commerce/orders/[id]/cancel-in-shopify', () => {
  it('only an admin; the email only when it is exactly true', async () => {
    for (const role of ['viewer', 'agent']) {
      h.role = role;
      expect((await post()).status).toBe(403);
    }
    expect(h.cancel).not.toHaveBeenCalled();
    h.role = 'admin';
    expect(await post({ notify_customer: 'yes' })).toEqual({ status: 200, body: { outcome: 'requested' } });
    await post({ notify_customer: true });
    expect(h.cancel.mock.calls.map((c: unknown[]) => c.slice(1))).toEqual([['order-1', { notifyCustomer: false }], ['order-1', { notifyCustomer: true }]]);
  });

  it('a refusal carries its code', async () => {
    h.cancel.mockRejectedValueOnce(new ShopifyCancelError('already_paid', 409));
    expect(await post()).toEqual({ status: 409, body: { error: 'Not cancelled', code: 'already_paid' } });
  });
});
