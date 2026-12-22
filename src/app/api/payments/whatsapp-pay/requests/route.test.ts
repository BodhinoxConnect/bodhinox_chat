import { beforeEach, expect, it, vi } from 'vitest';

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' };
const h = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ctx,
  toErrorResponse: () => Response.json({}, { status: 500 }),
}));
vi.mock('@/lib/payments/whatsapp-pay/enabled', () => ({ whatsappPayEnabled: () => true }));
vi.mock('@/lib/payments/whatsapp-pay/requests', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/whatsapp-pay/requests')>()),
  createWhatsAppPayRequest: h.create, // the only step that stores a request or claims a send
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: async () => ({ success: true }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));

import { POST } from './route';

const valid = {
  currency: 'INR', message: 'Please pay', conversation_id: '33333333-3333-4333-8333-333333333333', client_request_id: '44444444-4444-4444-8444-444444444444',
};
const post = (body: unknown) => POST(new Request('http://localhost/api/payments/whatsapp-pay/requests', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  h.create.mockReset().mockResolvedValue({ request: { id: 'r' }, outcome: 'created', send: null });
});

it.each(['500,00', '1,5', '500 USD', '9'.repeat(100_000)])('refuses the unclear amount %.12s before a request exists', async (amount) => {
  const res = await post({ ...valid, amount });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: 'invalid_amount' });
  expect(h.create).not.toHaveBeenCalled();
});

it.each([{ amount: '1,234.50' }, { amount: 1234.5 }, { amount_minor: 123450 }])('reads %j', async (input) => {
  expect((await post({ ...valid, ...input })).status).toBe(201);
  expect(h.create).toHaveBeenCalledTimes(1);
  expect(h.create.mock.calls[0][0]).toMatchObject({ accountId: ctx.accountId, userId: ctx.userId, amountMinor: 123450 });
});
