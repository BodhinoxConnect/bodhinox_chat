import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' };
type Row = { id: string; provider: 'razorpay' | 'payu'; mode: 'test' | 'live'; key_id: string; connected_at: Date; merchant_id: string | null; is_default: boolean };
const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  getCurrentAccount: vi.fn(),
  rows: new Map<string, Row>(),
  saved: [] as Record<string, string>[],
  test: vi.fn<() => Promise<{ ok: true } | { ok: false; reason: 'auth' | 'unreachable' }>>(async () => ({ ok: true })),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  getCurrentAccount: h.getCurrentAccount,
  toErrorResponse: (e: unknown) => Response.json({ error: 'Forbidden' }, { status: (e as { status?: number })?.status ?? 403 }),
}));
vi.mock('@/lib/auth/csrf', () => ({ appOrigin: () => 'https://app.example.test' }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/payments/payu', () => ({ testCredentials: h.test }));
vi.mock('@/lib/payments/providers', () => ({
  PaymentProviderError: class extends Error {},
  getPaymentProvider: async (_tx: unknown, _a: string, provider = 'razorpay') => h.rows.get(provider) ?? null,
  savePayuProvider: async (_tx: unknown, _a: string, input: Record<string, string>) => {
    h.saved.push(input);
    const row: Row = { id: 'p2', provider: 'payu', mode: input.mode as 'test', key_id: input.merchantKey, connected_at: new Date('2026-12-18T10:00:00Z'),
      merchant_id: input.merchantId, is_default: false };
    h.rows.set('payu', row);
    return row;
  },
  deletePaymentProvider: async (_tx: unknown, _a: string, provider: string) => h.rows.delete(provider),
}));
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));

import { DELETE, GET, PUT } from './route';

const VALID = { merchant_key: 'TestKey01', salt: 'test-salt-secret', client_id: 'test-client', client_secret: 'test-client-secret-value', merchant_id: '8800001', mode: 'test' };
const put = (body: unknown) => PUT(new Request('http://localhost/api/payments/payu/settings', { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PAYU_ENABLED = 'true';
  h.rows = new Map(); h.saved = [];
  h.requireRole.mockResolvedValue(ctx);
  h.getCurrentAccount.mockResolvedValue({ ...ctx, role: 'viewer' });
  h.test.mockResolvedValue({ ok: true });
});
afterEach(() => { delete process.env.PAYU_ENABLED; });

describe('PayU settings', () => {
  it('while switched off: GET answers { enabled: false }, PUT and DELETE 404', async () => {
    delete process.env.PAYU_ENABLED;
    expect(await (await GET()).json()).toEqual({ enabled: false });
    expect((await put(VALID)).status).toBe(404);
    expect((await DELETE()).status).toBe(404);
    expect(h.saved).toEqual([]);
  });

  it('saves only for admins, only after PayU accepts the client, and never returns a secret', async () => {
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('role'), { status: 403 }));
    expect((await put(VALID)).status).toBe(403);
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('role'), { status: 403 }));
    expect((await DELETE()).status).toBe(403);
    expect(h.requireRole).toHaveBeenCalledWith('admin');

    const res = await put(VALID);
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    for (const secret of [VALID.salt, VALID.client_secret]) expect(text).not.toContain(secret);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toMatchObject({ enabled: true, connected: true, mode: 'test', merchant_key: 'TestKey01', merchant_id: '8800001',
      is_default: false, default_provider: 'payu', razorpay_connected: false, webhook_url: `https://app.example.test/api/payments/payu/webhook/${ctx.accountId}` });
    expect(h.test).toHaveBeenCalledWith({ clientId: 'test-client', clientSecret: VALID.client_secret, mode: 'test' });
    expect(h.saved[0]).toEqual({ merchantKey: 'TestKey01', salt: VALID.salt, clientId: 'test-client', clientSecret: VALID.client_secret, merchantId: '8800001', mode: 'test' });

    const read = await GET();
    expect(await read.text()).not.toContain(VALID.salt);
  });

  it('refuses invalid fields with 400, rejected credentials with 400 auth and an unreachable PayU with 502', async () => {
    for (const bad of [{ ...VALID, merchant_key: 'bad key!' }, { ...VALID, merchant_id: 'M123' }, { ...VALID, mode: 'prod' }, { ...VALID, salt: '' },
      { ...VALID, client_secret: 'x'.repeat(201) }, []]) {
      expect((await put(bad)).status).toBe(400);
    }
    h.test.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    const rejected = await put(VALID);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ code: 'auth' });
    h.test.mockResolvedValueOnce({ ok: false, reason: 'unreachable' });
    expect((await put(VALID)).status).toBe(502);
    expect(h.saved).toEqual([]);
  });

  it('reports Razorpay as the link provider unless PayU is the default', async () => {
    h.rows.set('razorpay', { id: 'p1', provider: 'razorpay', mode: 'test', key_id: 'rzp_test_x', connected_at: new Date(), merchant_id: null, is_default: false });
    await put(VALID);
    expect(await (await GET()).json()).toMatchObject({ default_provider: 'razorpay', razorpay_connected: true });
    h.rows.get('payu')!.is_default = true;
    expect(await (await GET()).json()).toMatchObject({ default_provider: 'payu', is_default: true });
    expect(await (await DELETE()).json()).toEqual({ removed: true });
  });
});
