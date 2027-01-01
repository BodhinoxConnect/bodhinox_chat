import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' };
const CONV = '33333333-3333-4333-8333-333333333333';
const REQ = '44444444-4444-4444-8444-444444444444';
const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  create: vi.fn(),
  list: vi.fn(async () => [] as unknown[]),
  send: vi.fn(),
  limited: new Set<string>(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (e: unknown) => Response.json({ error: 'Forbidden' }, { status: (e as { status?: number })?.status ?? 500 }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/jobs/dispatch', () => ({ UncertainDispatchError: class UncertainDispatchError extends Error {} }));
vi.mock('@/lib/payments/links', async (orig) => {
  const real = await orig<typeof import('@/lib/payments/links')>();
  return { ...real, createPaymentLinkRecord: h.create, listPaymentLinks: h.list, sendPaymentLinkMessage: h.send };
});
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (key: string) => ({ success: ![...h.limited].some((k) => key.startsWith(k)) }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));

import { requestPaymentReference } from '@/lib/payments/links';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { GET, POST } from './route';

const link = (status = 'created') => ({ id: '55555555-5555-4555-8555-555555555555', status, short_url: status === 'created' ? 'https://rzp.io/l/abc' : null, amount_minor: 49950, currency: 'INR' });
const post = (body: unknown) => POST(new Request('http://localhost/api/payments/links', { method: 'POST', body: JSON.stringify(body) }));
const valid = { amount: '499.50', currency: 'inr', client_request_id: REQ };

beforeEach(() => {
  vi.clearAllMocks();
  h.limited.clear();
  h.requireRole.mockResolvedValue(ctx);
  h.create.mockResolvedValue({ link: link(), outcome: 'created' });
});

it('creates a link for agents and above, keyed by the request id', async () => {
  const res = await post({ ...valid, description: 'Order 7', conversation_id: CONV, expire_minutes: 60 });
  expect(res.status).toBe(201);
  expect(h.requireRole).toHaveBeenCalledWith('agent');
  const input = h.create.mock.calls[0][0];
  expect(input).toMatchObject({
    accountId: ctx.accountId, actor: { kind: 'agent', userId: ctx.userId, role: 'agent' }, amountMinor: 49950, currency: 'INR',
    description: 'Order 7', conversationId: CONV, referenceId: requestPaymentReference(ctx.accountId, ctx.userId, REQ),
  });
  expect(input.expireBy.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
  expect(await res.json()).toMatchObject({ link: { id: link().id }, outcome: 'created', send: null });
});

it('refuses viewers', async () => {
  h.requireRole.mockRejectedValueOnce(Object.assign(new Error('role'), { status: 403 }));
  expect((await post(valid)).status).toBe(403);
  expect(h.create).not.toHaveBeenCalled();
});

it('returns the stored link for a replayed request id with 200', async () => {
  h.create.mockResolvedValueOnce({ link: link(), outcome: 'existing' });
  expect((await post(valid)).status).toBe(200);
});

it('checks input before anything reaches Razorpay', async () => {
  for (const body of [
    { ...valid, client_request_id: undefined },
    { ...valid, amount: '12.345' },
    { ...valid, amount: '-5' },
    { ...valid, amount: undefined },
    { ...valid, expire_minutes: 5 },
    { ...valid, description: 'x'.repeat(2049) },
    { ...valid, send: true },
    { ...valid, conversation_id: CONV, send: true, message: 'x'.repeat(901) },
  ]) {
    expect((await post(body)).status).toBe(400);
  }
  expect((await post({ ...valid, conversation_id: 'nope' })).status).toBe(404);
  expect(h.create).not.toHaveBeenCalled();
});

it('is rate limited per agent and per workspace', async () => {
  h.limited.add('paymentLink:');
  expect((await post(valid)).status).toBe(429);
  h.limited.clear();
  h.limited.add('paymentLinkAccount:');
  expect((await post(valid)).status).toBe(429);
  expect(h.create).not.toHaveBeenCalled();
});

it('reports a provider refusal as 502 with the failed link', async () => {
  h.create.mockResolvedValueOnce({ link: link('failed'), outcome: 'rejected', reason: 'invalid_request' });
  const res = await post(valid);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({ code: 'provider_rejected', link: { status: 'failed' } });
});

it('sends the created link into the conversation once per request id', async () => {
  h.send.mockResolvedValueOnce({ whatsappMessageId: 'wamid.1', messageId: 'm1' });
  const res = await post({ ...valid, conversation_id: CONV, send: true, message: 'Pay here' });
  expect(h.send).toHaveBeenCalledWith({ accountId: ctx.accountId, userId: ctx.userId, role: 'agent', linkId: link().id, message: 'Pay here', intentKey: `payment-link:${link().id}:send:${REQ}`, manual: true });
  expect(await res.json()).toMatchObject({ send: { status: 'sent', message_id: 'm1' } });

  h.send.mockRejectedValueOnce(new UncertainDispatchError());
  expect(await (await post({ ...valid, conversation_id: CONV, send: true })).json()).toMatchObject({ send: { status: 'uncertain' } });
});

it('does not send a link whose create outcome is still unknown', async () => {
  h.create.mockResolvedValueOnce({ link: link('unknown'), outcome: 'unknown' });
  const res = await post({ ...valid, conversation_id: CONV, send: true });
  expect(res.status).toBe(201);
  expect(h.send).not.toHaveBeenCalled();
  expect(await res.json()).toMatchObject({ outcome: 'unknown', send: null });
});

it('lists links for agents with validated filters', async () => {
  h.list.mockResolvedValueOnce([link()]);
  const res = await GET(new Request(`http://localhost/api/payments/links?status=paid&conversation_id=${CONV}&limit=10`));
  expect(res.status).toBe(200);
  expect(h.list).toHaveBeenCalledWith({}, ctx.accountId, expect.objectContaining({ status: 'paid', conversationId: CONV, limit: 10 }));
  expect((await GET(new Request('http://localhost/api/payments/links?status=bogus'))).status).toBe(400);
  expect((await GET(new Request('http://localhost/api/payments/links?order_id=x'))).status).toBe(400);
  expect((await GET(new Request('http://localhost/api/payments/links?before=nope'))).status).toBe(400);
});

it('refuses an amount whose commas are not a grouping, and still reads well-formed ones', async () => {
  for (const amount of ['500,00', '1,5']) {
    const res = await post({ ...valid, amount });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_amount' });
  }
  expect(h.create).not.toHaveBeenCalled();
  for (const input of [{ amount: '1,234.50' }, { amount: '1234.50' }, { amount: 1234.5 }, { amount: undefined, amount_minor: 123450 }]) {
    h.create.mockClear();
    expect((await post({ ...valid, ...input })).status).toBe(201);
    expect(h.create.mock.calls[0][0]).toMatchObject({ amountMinor: 123450, currency: 'INR' });
  }
});

describe('item lines and an expiry date (backlog 332)', () => {
  const items = [{ name: 'Rose soap', quantity: 2, unit_amount_minor: 25_000 }, { name: 'Candle', quantity: 1, unit_amount_minor: 10_050 }];
  const base = { currency: 'INR', client_request_id: REQ };
  const refused = async (body: unknown, code: string) => {
    const res = await post(body);
    expect(res.status, code).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    expect(h.create).not.toHaveBeenCalled();
  };
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  beforeEach(() => vi.stubEnv('PAYMENT_REQUEST_ITEMS_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());

  it('works the amount out from the lines and refuses another one', async () => {
    for (const amount of [{}, { amount: '600.50' }, { amount_minor: 60_050 }, { amount: null }, { amount: null, amount_minor: null }, { amount: '600.50', amount_minor: null }]) {
      h.create.mockClear();
      expect((await post({ ...base, ...amount, items })).status).toBe(201);
      expect(h.create.mock.calls[0][0]).toMatchObject({ amountMinor: 60_050, items });
    }
    h.create.mockClear();
    for (const amount of [{ amount: null }, { amount: '600.50', amount_minor: null }]) await refused({ ...base, ...amount }, 'invalid_amount'); // no lines: as before
    await refused({ ...base, amount: '600.49', items }, 'items_total');
    await refused({ ...base, amount_minor: 1, items }, 'items_total');
    await refused({ ...base, items: [] }, 'invalid_items');
    await refused({ ...base, items: [{ ...items[0], quantity: 0 }] }, 'invalid_items');
    await refused({ ...base, items: [{ ...items[0], unit_amount_minor: Number.MAX_SAFE_INTEGER }] }, 'invalid_amount');
    await refused({ ...base, items: [{ ...items[0], unit_amount_minor: 0 }] }, 'invalid_amount');
  });

  it('takes an exact end between 16 minutes and 180 days from now', async () => {
    const at = inMinutes(90);
    expect((await post({ ...valid, expires_at: at })).status).toBe(201);
    expect(h.create.mock.calls[0][0].expireBy.toISOString()).toBe(at);
    expect(h.create.mock.calls[0][0].expireByChosen).toBe(true);
    h.create.mockClear();
    for (const expires_at of [inMinutes(-5), inMinutes(15), inMinutes(181 * 24 * 60), 'tomorrow', '2027-13-45T10:00:00Z', at.slice(0, 16), 5]) await refused({ ...valid, expires_at }, 'invalid_expiry');
    await refused({ ...valid, expires_at: at, expire_minutes: 60 }, 'invalid_expiry');
  });

  it('is refused, and not offered, while the switch is off; expire_minutes still works', async () => {
    const list = () => GET(new Request('http://localhost/api/payments/links?limit=1')).then((res) => res.json());
    expect(await list()).toEqual({ links: [], request_items: true });
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('PAYMENT_REQUEST_ITEMS_ENABLED', value);
      expect(await list()).toEqual({ links: [] });
      await refused({ ...base, items }, 'items_off');
      await refused({ ...valid, expires_at: inMinutes(90) }, 'items_off');
    }
    expect((await post({ ...valid, expire_minutes: 60, items: null, expires_at: null })).status).toBe(201);
    expect(h.create.mock.calls[0][0]).toMatchObject({ amountMinor: 49_950, items: null, expireByChosen: false });
  });

  it('keeps the role check and the limits', async () => {
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('role'), { status: 403 }));
    expect((await post({ ...base, items })).status).toBe(403);
    h.limited.add('paymentLink:');
    expect((await post({ ...base, items })).status).toBe(429);
    expect(h.create).not.toHaveBeenCalled();
  });
});
