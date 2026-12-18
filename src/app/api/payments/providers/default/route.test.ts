import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' };
const h = vi.hoisted(() => ({ requireRole: vi.fn(), connected: new Set<string>(), set: [] as string[] }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (e: unknown) => Response.json({ error: 'Forbidden' }, { status: (e as { status?: number })?.status ?? 403 }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/payments/providers', () => {
  class PaymentProviderError extends Error {}
  return {
    PaymentProviderError,
    setDefaultLinkProvider: async (_tx: unknown, _a: string, provider: string) => {
      if (!h.connected.has(provider)) throw new PaymentProviderError('not_connected');
      h.set.push(provider);
    },
  };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));

import { PUT } from './route';

const put = (body: unknown) => PUT(new Request('http://localhost/api/payments/providers/default', { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PAYU_ENABLED = 'true';
  h.connected = new Set(['razorpay', 'payu']); h.set = [];
  h.requireRole.mockResolvedValue(ctx);
});
afterEach(() => { delete process.env.PAYU_ENABLED; });

it('sets the default for admins only', async () => {
  h.requireRole.mockRejectedValueOnce(Object.assign(new Error('role'), { status: 403 }));
  expect((await put({ provider: 'payu' })).status).toBe(403);
  expect(h.requireRole).toHaveBeenCalledWith('admin');
  const res = await put({ provider: 'payu' });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ default_provider: 'payu' });
  expect(h.set).toEqual(['payu']);
});

it('answers 404 for every provider while switched off (no write), 404 for a provider with no row; 400 for anything else', async () => {
  delete process.env.PAYU_ENABLED;
  expect((await put({ provider: 'payu' })).status).toBe(404);
  expect((await put({ provider: 'razorpay' })).status).toBe(404);
  expect(h.set).toEqual([]);
  process.env.PAYU_ENABLED = 'true';
  expect((await put({ provider: 'razorpay' })).status).toBe(200);
  h.connected.delete('razorpay');
  expect((await put({ provider: 'razorpay' })).status).toBe(404);
  expect((await put({ provider: 'stripe' })).status).toBe(400);
  expect(h.set).toEqual(['razorpay']);
});
