// ca3-a: POST /api/voice/wallet/topups with the library mocked: the switch (404 before the session is read), role, CSRF, permission, the
// two rate limits and the body, in that order; and what the answer holds.
import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', TOPUP = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', restricted: false, mutationOk: true, steps: [] as string[], refuse: '', startTopup: vi.fn() }));
vi.mock('@/lib/auth/account', async () => {
  const { AuthError, ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  return {
    requireRole: async (min: 'admin') => {
      h.steps.push(`role:${min}`);
      if (!hasMinRole(h.role as 'admin', min)) throw new ForbiddenError('Insufficient workspace role');
      return { userId: USER, accountId: ACCOUNT, role: h.role };
    },
    toErrorResponse: (error: unknown) => Response.json({ error: 'x' }, { status: error instanceof AuthError ? error.status : 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return { requireSession: async () => ({}), assertMutation: async () => { h.steps.push('mutation'); if (!h.mutationOk) throw new ForbiddenError('Invalid request origin'); } };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return { requirePermission: async (_: unknown, name: string) => { h.steps.push(name); if (h.restricted) throw new ForbiddenError('Off'); } };
});
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (key: string) => { h.steps.push(key); return { success: key !== h.refuse }; },
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/billing/voice-topups', () => ({ startTopup: h.startTopup }));

import { POST } from './route';

const post = (body: unknown = { rupees: 500 }) => POST(new Request('http://localhost/api/voice/wallet/topups', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));
const ORDER = { topupId: TOPUP, orderId: 'order_One1', keyId: 'rzp_test_x', amountMinor: 59_000, prefill: { name: 'Clinic', email: 'clinic@example.invalid' }, notes: { topup_id: TOPUP } };

beforeEach(() => {
  Object.assign(h, { role: 'admin', restricted: false, mutationOk: true, steps: [], refuse: '' });
  h.startTopup.mockReset().mockResolvedValue(ORDER);
  vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
  vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
});

it('checks everything in order and answers only what the payment window needs', async () => {
  const response = await post();
  expect(response.status).toBe(201);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ order_id: 'order_One1', amount: 59_000, key_id: 'rzp_test_x', prefill: ORDER.prefill, notes: ORDER.notes });
  expect(h.steps).toEqual(['role:admin', 'mutation', 'settings.billing', `voice:topups:${USER}`, `voiceTopups:${ACCOUNT}`]);
  expect(h.startTopup).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER }), 500);
});

it('is absent, before the session is read, while the calling balance or AI calling is off', async () => {
  for (const name of ['VOICE_WALLET_ENABLED', 'VOICE_AGENT_ENABLED']) {
    vi.stubEnv(name, '');
    expect((await post()).status).toBe(404);
    vi.stubEnv(name, 'true');
  }
  expect(h.steps).toEqual([]);
});

it('starts nothing for an agent, a foreign origin, a role without billing, or too many tries of the member or the workspace', async () => {
  h.role = 'agent';
  expect((await post()).status).toBe(403);
  Object.assign(h, { role: 'admin', mutationOk: false });
  expect((await post()).status).toBe(403);
  Object.assign(h, { mutationOk: true, restricted: true });
  expect((await post()).status).toBe(403);
  for (const refuse of [`voice:topups:${USER}`, `voiceTopups:${ACCOUNT}`]) {
    Object.assign(h, { restricted: false, refuse });
    expect((await post()).status).toBe(429);
  }
  expect(h.startTopup).not.toHaveBeenCalled();
});

it('answers a refusal as its code, and passes an unreadable body on as no amount', async () => {
  h.startTopup.mockRejectedValue(Object.assign(new Error('invalid_amount'), { code: 'invalid_amount', status: 400 }));
  const response = await post('not json');
  expect([response.status, await response.json()]).toEqual([400, { error: 'invalid_amount', code: 'invalid_amount' }]);
  expect(h.startTopup).toHaveBeenCalledWith(expect.anything(), undefined);
});
