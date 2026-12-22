import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', limited: false, session: vi.fn(), get: vi.fn(), save: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ requireSession: h.session }));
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
vi.mock('@/lib/payments/nudge-settings', async (original) => ({
  ...(await original<typeof import('@/lib/payments/nudge-settings')>()), getPaymentNudges: h.get, savePaymentNudges: h.save,
}));

import { PaymentNudgeError } from '@/lib/payments/nudge-settings';
import { GET, PUT } from './route';

const input = { cod_prepaid: { enabled: true, percent_bps: 500, valid_hours: 6, template: null } };
const view = { cod_prepaid_available: true, ...input };
const put = (body: unknown) => PUT(new Request('http://localhost/api/commerce/marketing-settings/payment-nudges', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { role: 'admin', limited: false });
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.get.mockResolvedValue(view);
  h.save.mockResolvedValue(view);
  vi.stubEnv('COD_TO_PREPAID_ENABLED', 'true');
  vi.stubEnv('PAYMENT_REMINDERS_ENABLED', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/commerce/marketing-settings/payment-nudges', () => {
  it('does not exist while both switches are off: 404 before the session is read', async () => {
    vi.stubEnv('COD_TO_PREPAID_ENABLED', '');
    for (const res of [await GET(), await put(input)])
      expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([404, 'private, no-store', {}]);
    expect(h.session).not.toHaveBeenCalled();
    vi.stubEnv('PAYMENT_REMINDERS_ENABLED', 'true');
    expect((await GET()).status).toBe(200);
  });

  it('lets agents read, never cached, and only admins write', async () => {
    h.role = 'agent';
    const res = await GET();
    expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([200, 'private, no-store', view]);
    expect((await put(input)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
    h.role = 'viewer';
    expect((await GET()).status).toBe(403);
    h.role = 'admin';
    const saved = await put(input);
    expect([saved.status, saved.headers.get('Cache-Control')]).toEqual([200, 'private, no-store']);
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER, role: 'admin' }), input);
  });

  it('answers a bad body and every refusal with a code', async () => {
    const bad = await put({ cod_prepaid: { ...input.cod_prepaid, percent_bps: 0 } });
    expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid']);
    expect(h.save).not.toHaveBeenCalled();
    for (const code of ['unavailable', 'wrong_category', 'template_not_found'] as const) {
      h.save.mockRejectedValueOnce(new PaymentNudgeError(code));
      const res = await put(input);
      expect([res.status, (await res.json()).code]).toEqual([400, code]);
    }
  });

  it('is rate limited', async () => {
    h.limited = true;
    expect((await put(input)).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });
});
