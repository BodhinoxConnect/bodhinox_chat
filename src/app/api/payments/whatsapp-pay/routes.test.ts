import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' };
const CONV = '33333333-3333-4333-8333-333333333333';
const REQ = '44444444-4444-4444-8444-444444444444';
const NUM = '55555555-5555-4555-8555-555555555555';
const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  create: vi.fn(),
  load: vi.fn(),
  list: vi.fn(),
  save: vi.fn(),
  view: vi.fn(),
  recheck: vi.fn(),
  cancel: vi.fn(),
  listRequests: vi.fn(),
  rate: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (e: unknown) => Response.json({ error: 'error' }, { status: (e as { status?: number })?.status ?? 500 }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: h.rate, rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/payments/whatsapp-pay/requests', async (orig) => ({
  PAY_REQUEST_CURSOR: (await orig<typeof import('@/lib/payments/whatsapp-pay/requests')>()).PAY_REQUEST_CURSOR,
  createWhatsAppPayRequest: h.create, getPayRequestView: h.view, listPayRequests: h.listRequests,
  WA_PAY_REQUEST_STATUSES: ['claimed', 'sent', 'paid', 'failed', 'cancelled', 'expired', 'rejected', 'unknown'],
}));
vi.mock('@/lib/payments/whatsapp-pay/order-status', () => ({ recheckPayRequest: h.recheck, cancelPayRequest: h.cancel }));
vi.mock('@/lib/payments/whatsapp-pay/eligibility', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/whatsapp-pay/eligibility')>()), loadPayInChatFacts: h.load,
}));
vi.mock('@/lib/payments/whatsapp-pay/configs', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/whatsapp-pay/configs')>()), listPayConfigs: h.list, savePayConfig: h.save,
}));

import * as configs from './configs/route';
import * as eligibility from './eligibility/route';
import * as requests from './requests/route';
import * as requestById from './requests/[id]/route';
import { WhatsAppPayError } from '@/lib/payments/whatsapp-pay/errors';

const post = (body: unknown) => requests.POST(new Request('http://localhost/api/payments/whatsapp-pay/requests', { method: 'POST', body: JSON.stringify(body) }));
const valid = { amount: '499.50', currency: 'INR', message: 'Please pay', conversation_id: CONV, client_request_id: REQ };
const configBody = {
  whatsapp_config_id: NUM, enabled: true, configuration_name: 'acme-razorpay', goods_type: 'digital-goods', importer_name: 'Acme',
  importer_address: { address_line1: '12 MG Road', city: 'Bengaluru', zone_code: 'KA', postal_code: '560001', country_code: 'IN' },
};
const put = (body: unknown) => configs.PUT(new Request('http://localhost/api/payments/whatsapp-pay/configs', { method: 'PUT', body: JSON.stringify(body) }));
const eligible = (id: string) => eligibility.GET(new Request(`http://localhost/api/payments/whatsapp-pay/eligibility?conversation_id=${id}`));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
  h.requireRole.mockResolvedValue(ctx);
  h.create.mockResolvedValue({ request: { id: 'r' }, outcome: 'created', send: { status: 'sent', message_id: 'm' } });
  h.save.mockResolvedValue({ whatsapp_config_id: NUM });
  h.list.mockResolvedValue({ razorpay_connected: true, numbers: [] });
  h.rate.mockResolvedValue({ success: true });
  h.view.mockResolvedValue({ id: REQ, status: 'sent' });
});
afterEach(() => vi.unstubAllEnvs());

describe('switch off', () => {
  it('every route answers 404 whatsapp_pay_disabled and never calls the lib', async () => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
    for (const res of [await post(valid), await configs.GET(), await put(configBody), await eligible(CONV)]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: 'whatsapp_pay_disabled' });
    }
    expect(h.create).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.load).not.toHaveBeenCalled();
  });

  it('still checks the session first (401 before the switch)', async () => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('auth'), { status: 401 }));
    expect((await post(valid)).status).toBe(401);
  });
});

describe('POST requests', () => {
  it('creates for agents, keyed by the client request id', async () => {
    const res = await post({ ...valid, expire_minutes: 60 });
    expect(res.status).toBe(201);
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    expect(h.create.mock.calls[0][0]).toMatchObject({ accountId: ctx.accountId, userId: ctx.userId, conversationId: CONV,
      clientRequestId: REQ, amountMinor: 49950, message: 'Please pay', manual: true });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('returns 200 for an existing request', async () => {
    h.create.mockResolvedValueOnce({ request: { id: 'r' }, outcome: 'existing', send: { status: 'uncertain', error: 'x' } });
    expect((await post(valid)).status).toBe(200);
  });

  it.each([
    [{ ...valid, client_request_id: undefined }, 400],
    [{ ...valid, client_request_id: 'nope' }, 400],
    [{ ...valid, currency: 'USD' }, 400],
    [{ ...valid, amount: 'abc' }, 400],
    [{ ...valid, amount: '0.50' }, 400],
    [{ ...valid, amount: '500001' }, 400],
    [{ ...valid, conversation_id: undefined }, 404],
    [{ ...valid, message: 'x'.repeat(1025) }, 400],
    [{ ...valid, message: '' }, 400],
    [{ ...valid, expire_minutes: 30 }, 400],
    [{ ...valid, amount: undefined, items: [{ name: 'Tea', amount_minor: 100, quantity: 0 }] }, 400],
  ])('refuses bad input %#', async (body, status) => {
    const res = await post(body);
    expect(res.status).toBe(status);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('reports the codes', async () => {
    expect(await (await post({ ...valid, currency: 'USD' })).json()).toMatchObject({ code: 'currency_not_supported' });
    expect(await (await post({ ...valid, amount: '500001' })).json()).toMatchObject({ code: 'amount_too_large' });
    expect(await (await post({ ...valid, client_request_id: 'x' })).json()).toMatchObject({ code: 'client_request_id' });
  });
});

describe('configs', () => {
  it('refuses an agent (403) on GET and PUT', async () => {
    h.requireRole.mockImplementation(async (role: string) => { if (role === 'admin') throw Object.assign(new Error('role'), { status: 403 }); return ctx; });
    expect((await configs.GET()).status).toBe(403);
    expect((await put(configBody)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('validates the PUT body before saving', async () => {
    for (const bad of [
      { ...configBody, configuration_name: 'has space' },
      { ...configBody, goods_type: 'services' },
      { ...configBody, whatsapp_config_id: 'x' },
      { ...configBody, importer_address: { ...configBody.importer_address, postal_code: '1234' } },
      { ...configBody, importer_address: { ...configBody.importer_address, zone_code: 'Karnataka' } },
      { ...configBody, importer_name: '' },
    ]) {
      const res = await put(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_config' });
    }
    expect(h.save).not.toHaveBeenCalled();
    expect((await put(configBody)).status).toBe(200);
    expect(h.save.mock.calls[0][1]).toMatchObject({ whatsappConfigId: NUM, enabled: true, configurationName: 'acme-razorpay', countryOfOrigin: 'India' });
    expect(h.requireRole).toHaveBeenCalledWith('admin');
  });

  it('lists for admins', async () => {
    const res = await configs.GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ razorpay_connected: true, numbers: [] });
  });
});

describe('eligibility', () => {
  it('requires a uuid conversation id', async () => {
    const res = await eligible('not-a-uuid');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'conversation_not_found' });
    expect(h.load).not.toHaveBeenCalled();
  });

  it('404s an invisible conversation and answers the decision otherwise', async () => {
    h.load.mockResolvedValueOnce(null);
    expect((await eligible(CONV)).status).toBe(404);
    h.load.mockResolvedValueOnce({
      facts: { enabled: true, channel: 'whatsapp', blocked: false, windowOpen: false, numberConnected: true, hasTarget: true,
        config: null, razorpayConnected: true, hasBeneficiary: false },
      config: null, send: null,
    });
    expect(await (await eligible(CONV)).json()).toEqual({ pay_in_chat: false, reason: 'window_closed', goods_type: null });
    expect(h.requireRole).toHaveBeenCalledWith('agent');
  });
});

describe('requests/[id]', () => {
  const params = (id = REQ) => ({ params: Promise.resolve({ id }) });
  const getOne = (id?: string) => requestById.GET(new Request(`http://localhost/api/payments/whatsapp-pay/requests/${id ?? REQ}`), params(id));
  const act = (body: unknown, id?: string) => requestById.POST(new Request(`http://localhost/api/payments/whatsapp-pay/requests/${id ?? REQ}`,
    { method: 'POST', body: JSON.stringify(body) }), params(id));

  it('answers 404 whatsapp_pay_disabled with the switch off before any lookup', async () => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
    for (const res of [await getOne(), await act({ action: 'recheck' }), await act({ action: 'cancel' })]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: 'whatsapp_pay_disabled' });
    }
    expect(h.view).not.toHaveBeenCalled();
    expect(h.recheck).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.rate).not.toHaveBeenCalled();
  });

  it('requires an agent (a viewer is refused)', async () => {
    h.requireRole.mockRejectedValue(Object.assign(new Error('role'), { status: 403 }));
    expect((await getOne()).status).toBe(403);
    expect((await act({ action: 'cancel' })).status).toBe(403);
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('404s a bad uuid and a request the caller cannot see', async () => {
    const bad = await getOne('nope');
    expect(bad.status).toBe(404);
    expect(await bad.json()).toMatchObject({ code: 'not_found' });
    expect((await act({ action: 'recheck' }, 'nope')).status).toBe(404);
    h.view.mockResolvedValueOnce(null);
    expect((await act({ action: 'cancel' })).status).toBe(404);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('returns one request with no-store', async () => {
    const res = await getOne();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ request: { id: REQ, status: 'sent' } });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('refuses an unknown action (400) and a rate-limited caller (429)', async () => {
    const res = await act({ action: 'refund' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'action' });
    h.rate.mockResolvedValueOnce({ success: false });
    expect((await act({ action: 'recheck' })).status).toBe(429);
    expect(h.recheck).not.toHaveBeenCalled();
    expect(h.rate).toHaveBeenCalledWith(`paymentLinkAction:${ctx.userId}`, expect.anything());
  });

  it('runs recheck and cancel as the worker and maps their codes', async () => {
    h.recheck.mockResolvedValueOnce({ request: { id: REQ, status: 'paid' }, changed: true });
    const res = await act({ action: 'recheck' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ request: { id: REQ, status: 'paid' }, changed: true });
    expect(h.recheck).toHaveBeenCalledWith(ctx.accountId, REQ);
    h.cancel.mockResolvedValueOnce({ request: { id: REQ, status: 'cancelled' }, cancelled: true });
    expect((await act({ action: 'cancel' })).status).toBe(200);
    expect(h.cancel).toHaveBeenCalledWith(ctx.accountId, ctx.userId, REQ);
    for (const [code, status] of [['not_cancellable', 409], ['payment_in_progress', 409], ['cancel_rejected', 409], ['cancel_uncertain', 409],
      ['provider_unavailable', 502], ['not_found', 404]] as const) {
      h.cancel.mockRejectedValueOnce(new WhatsAppPayError(code));
      const r = await act({ action: 'cancel' });
      expect(r.status).toBe(status);
      expect(await r.json()).toMatchObject({ code });
    }
    h.recheck.mockRejectedValueOnce(new WhatsAppPayError('provider_unavailable'));
    expect((await act({ action: 'recheck' })).status).toBe(502);
  });
});

describe('GET /requests', () => {
  const list = (query = '') => requests.GET(new Request(`http://localhost/api/payments/whatsapp-pay/requests${query}`));
  beforeEach(() => h.listRequests.mockResolvedValue({ requests: [{ id: REQ, status: 'sent' }], nextBefore: '2026-12-01T00:00:00.000Z' }));

  it('answers 404 whatsapp_pay_disabled with the switch off before any lookup', async () => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
    const res = await list('?status=nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'whatsapp_pay_disabled' });
    expect(h.listRequests).not.toHaveBeenCalled();
  });

  it('requires an agent', async () => {
    h.requireRole.mockRejectedValue(Object.assign(new Error('role'), { status: 403 }));
    expect((await list()).status).toBe(403);
    expect(h.requireRole).toHaveBeenCalledWith('agent');
  });

  it('refuses an unknown status and a bad date', async () => {
    expect((await list('?status=settled')).status).toBe(400);
    expect((await list('?before=yesterday')).status).toBe(400);
    expect((await list('?before=2026-12-02T00:00:00.000Z')).status).toBe(400);
    expect((await list(`?before=${encodeURIComponent(`2026-13-02T00:00:00.000000Z|${REQ}`)}`)).status).toBe(400);
    expect(h.listRequests).not.toHaveBeenCalled();
  });

  it('pages newest first in the caller\'s workspace, never cached', async () => {
    const cursor = `2026-12-02T00:00:00.123456Z|${REQ}`;
    const res = await list(`?status=sent&before=${encodeURIComponent(cursor)}`);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ requests: [{ id: REQ, status: 'sent' }], next_before: '2026-12-01T00:00:00.000Z' });
    expect(h.listRequests).toHaveBeenCalledWith(expect.anything(), ctx.accountId, { status: 'sent', before: cursor, limit: 50 });
  });
});
