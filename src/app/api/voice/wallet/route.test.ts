// ca3-a: GET and PUT /api/voice/wallet and GET /api/voice/wallet/entries with the library mocked: the checks before it, in their order, the body,
// and 404 for "not here". What the library itself hides and shows: src/lib/voice/wallet/view.integration.test.ts.
import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', restricted: false, mutationOk: true, steps: [] as string[], getWallet: vi.fn(), saveWalletCaps: vi.fn(), walletEntries: vi.fn() }));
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
  RATE_LIMITS: { adminAction: { limit: 10, windowMs: 1 } },
  checkRateLimit: async (key: string) => { h.steps.push(key); return { success: true }; },
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));
vi.mock('@/lib/voice/wallet/view', () => ({ getWallet: h.getWallet, saveWalletCaps: h.saveWalletCaps, walletEntries: h.walletEntries }));

import { GET as ENTRIES } from './entries/route';
import { GET, PUT } from './route';

const URL_ = 'http://localhost/api/voice/wallet';
const get = () => GET(new Request(URL_));
const put = (body: unknown) => PUT(new Request(URL_, { method: 'PUT', body: JSON.stringify(body) }));
const entries = (query = '') => ENTRIES(new Request(`${URL_}/entries${query}`));
const CAPS = { daily_cap_rupees: 500, monthly_cap_rupees: null };

beforeEach(() => {
  Object.assign(h, { role: 'admin', restricted: false, mutationOk: true, steps: [] });
  h.getWallet.mockReset().mockResolvedValue({ on: true });
  h.saveWalletCaps.mockReset().mockResolvedValue({ on: true });
  h.walletEntries.mockReset().mockResolvedValue({ entries: [], next: null });
  vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
});

it('reads for an admin with billing, in this order, and is never cached', async () => {
  const response = await get();
  expect([response.status, response.headers.get('Cache-Control')]).toEqual([200, 'private, no-store']);
  expect(h.steps).toEqual(['role:admin', 'settings.billing', `voice:wallet-read:${USER}`]);
  expect((await entries('?before=42')).status).toBe(200);
  expect(h.walletEntries).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT }), '42');
});

it('refuses an agent and a role without billing on every method, and a change from another origin', async () => {
  for (const change of [{ role: 'agent' }, { restricted: true }]) {
    Object.assign(h, { role: 'admin', restricted: false }, change);
    expect([(await get()).status, (await entries()).status, (await put(CAPS)).status]).toEqual([403, 403, 403]);
  }
  Object.assign(h, { role: 'admin', restricted: false, mutationOk: false });
  expect((await put(CAPS)).status).toBe(403);
  for (const call of [h.getWallet, h.saveWalletCaps, h.walletEntries]) expect(call).not.toHaveBeenCalled();
});

it('answers 404 when the library has nothing to show; while AI calling is off reading still asks it and a change does not', async () => {
  for (const call of [h.getWallet, h.saveWalletCaps, h.walletEntries]) call.mockResolvedValue(null);
  expect([(await get()).status, (await entries()).status, (await put(CAPS)).status]).toEqual([404, 404, 404]);
  vi.stubEnv('VOICE_AGENT_ENABLED', '');
  h.getWallet.mockResolvedValue({ on: false });
  h.saveWalletCaps.mockClear();
  expect([(await get()).status, (await put(CAPS)).status]).toEqual([200, 404]);
  expect(h.saveWalletCaps).not.toHaveBeenCalled();
});

it('takes whole rupees or null for one or both limits, and only the cursor it gave', async () => {
  expect((await put(CAPS)).status).toBe(200);
  expect(h.saveWalletCaps).toHaveBeenCalledWith(expect.objectContaining({ userId: USER }), CAPS);
  // One limit alone goes on alone: nothing puts the other one back.
  expect((await put({ daily_cap_rupees: 5 })).status).toBe(200);
  expect(h.saveWalletCaps).toHaveBeenLastCalledWith(expect.anything(), { daily_cap_rupees: 5 });
  for (const body of [{}, { ...CAPS, daily_cap_rupees: 0 }, { ...CAPS, daily_cap_rupees: 1.5 }, { ...CAPS, daily_cap_rupees: '5' }, { ...CAPS, balance_paise: 1 }, null])
    expect((await put(body)).status, JSON.stringify(body)).toBe(400);
  expect(h.saveWalletCaps).toHaveBeenCalledTimes(2);
  for (const before of ['0', '-1', 'x', '', '1'.repeat(19)]) expect((await entries(`?before=${before}`)).status, before).toBe(400);
});
