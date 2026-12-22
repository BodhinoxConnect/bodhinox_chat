// POST /api/platform/ai/usage/prices/holds: only a super admin (ai_settings), through the console's mutation checks,
// answers a held price change; a malformed body never reaches the database; a stale answer is a 409. GET ../prices
// lists the holds for readers (ai_usage).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformPermission } from '@/lib/platform/permissions';

const h = vi.hoisted(() => ({
  role: 'super_admin' as 'super_admin' | 'billing',
  require: vi.fn(),
  query: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => { void strings; void values; return []; }),
}));
vi.mock('@/lib/platform/auth', async () => {
  const { AuthError } = await import('@/lib/auth/errors');
  const { platformCan } = await import('@/lib/platform/permissions');
  return {
    requirePlatformAdmin: h.require.mockImplementation(async (_request: Request, options: { permission: PlatformPermission }) => {
      if (!platformCan(h.role, options.permission)) throw new AuthError('forbidden', 403, 'platform_forbidden');
      return { email: 'staff@bodhinox.test', role: h.role };
    }),
    platformErrorResponse: (e: { status?: number; code?: string }) => Response.json({ error: e.code, code: e.code }, { status: e.status ?? 500 }),
  };
});
vi.mock('@/lib/db/prisma', () => ({ getPlatformPrisma: () => ({ $queryRaw: h.query }) }));
vi.mock('@/lib/platform/db', () => ({ platformDbError: (e: unknown) => { throw e; } }));
vi.mock('@/lib/platform/audit', () => ({ recordPlatformAudit: vi.fn(), hashRequestIp: () => null }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: async () => ({ success: true }) }));

import { GET as PRICES } from '../route';
import { POST } from './route';

const URL_ = 'https://crm.test/api/platform/ai/usage/prices';
const body = { id: '11111111-1111-4111-8111-111111111111', action: 'approve', input: 400_000, output: 2_000_000, reason: 'Checked on the OpenRouter site' };
const post = (b: unknown) => POST(new Request(`${URL_}/holds`, { method: 'POST', body: typeof b === 'string' ? b : JSON.stringify(b) }));

beforeEach(() => { h.role = 'super_admin'; h.query.mockImplementation(async () => [{ result: { approved: true } }]); });
afterEach(() => { h.query.mockReset(); h.require.mockClear(); });

describe('held price changes', () => {
  it('sends the answer with the numbers shown, through the mutation checks', async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ approved: true });
    expect(h.require).toHaveBeenCalledWith(expect.any(Request), { permission: 'ai_settings', mutation: true });
    expect(h.query.mock.calls[0].slice(1)).toEqual(['staff@bodhinox.test', body.reason, body.id, true, 400_000, 2_000_000]);
    await post({ ...body, action: 'dismiss' });
    expect(h.query.mock.calls[1][4]).toBe(false);
  });

  it('refuses a billing admin before anything runs', async () => {
    h.role = 'billing';
    const res = await post(body);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('platform_forbidden');
    expect(h.query).not.toHaveBeenCalled();
  });

  it.each([['not JSON', 'x{'], ['a bad id', { ...body, id: 'nope' }], ['an unknown action', { ...body, action: 'delete' }], ['an extra key', { ...body, provider: 'openai' }],
    ['a negative price', { ...body, input: -1 }], ['a fraction', { ...body, output: 1.5 }], ['a price as text', { ...body, input: '1' }], ['a short reason', { ...body, reason: '  too short' }]])(
    'refuses %s with 400 and no database call', async (_name, bad) => {
      const res = await post(bad);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid');
      expect(h.query).not.toHaveBeenCalled();
    });

  it.each(['ai_price_hold_not_open', 'ai_price_hold_changed', 'ai_price_hold_stale'])('maps %s to 409', async (code) => {
    h.query.mockRejectedValue(new Error(`Raw query failed. Code: 22023. Message: ERROR: ${code}`));
    const res = await post(body);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(code);
  });

  it('lists the holds with the prices for a reader', async () => {
    h.role = 'billing';
    const at = new Date('2026-12-22T00:00:00Z');
    h.query.mockImplementation(async (s) => (s.join('').includes('crm_platform_ai_price_holds()') ? [{ id: body.id, provider: 'openrouter', model: 'a/one', kind: 'chat',
      current_input_micro_usd_per_mtok: BigInt(1_000_000), current_output_micro_usd_per_mtok: BigInt(2_000_000), proposed_input_micro_usd_per_mtok: BigInt(400_000),
      proposed_output_micro_usd_per_mtok: BigInt(2_000_000), first_seen_at: at, last_seen_at: at }] : []));
    const res = await PRICES(new Request(URL_));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ prices: [], missing: [], holds: [{ id: body.id, provider: 'openrouter', model: 'a/one', kind: 'chat', currentInput: 1_000_000,
      currentOutput: 2_000_000, proposedInput: 400_000, proposedOutput: 2_000_000, firstSeen: at.toISOString(), lastSeen: at.toISOString() }] });
    expect(h.require).toHaveBeenCalledWith(expect.any(Request), { permission: 'ai_usage' });
  });
});
