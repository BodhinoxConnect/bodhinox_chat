import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const h = vi.hoisted(() => ({ role: 'admin', sessions: 0, saved: [] as unknown[][], limited: false, limits: [] as unknown[][] }));
const cost = { monthly_cap_minor: 50_000, month_spent_minor: 8631, month_messages: 1, month_unpriced: 0, rate_available: { marketing: true, utility: false, authentication: false } };

vi.mock('@/lib/auth/account', () => ({
  requireRole: async (minimum: AccountRole) => {
    h.sessions += 1;
    if (!hasMinRole(h.role as AccountRole, minimum)) throw Object.assign(new Error('Insufficient workspace role'), { status: 403 });
    return { accountId: 'acct', userId: 'u-1', role: h.role };
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_scope: unknown, fn: (tx: unknown) => unknown) => fn({ tx: true }) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (...args: unknown[]) => { h.limits.push(args); return { success: !h.limited }; },
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/broadcasts/cost-cap', () => ({
  COST_CAP_LIMITS: { minMinor: 100, maxMinor: 1_000_000_000 },
  readWorkspaceCost: async () => cost,
  saveMonthlyCap: async (_tx: unknown, ...args: unknown[]) => { h.saved.push(args); },
}));

import { GET, PUT } from './route';

const put = (body: unknown) => PUT(new Request('http://localhost/api/broadcasts/cost-cap', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }));

describe('/api/broadcasts/cost-cap', () => {
  beforeEach(() => { Object.assign(h, { role: 'admin', sessions: 0, saved: [], limited: false, limits: [] }); vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true'); });
  afterEach(() => vi.unstubAllEnvs());

  it('answers 404 before reading the session while the switch is off', async () => {
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', '');
    expect((await GET()).status).toBe(404);
    expect((await put({ monthlyCapMinor: 100 })).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it('gives agents the figures, uncached, and refuses viewers', async () => {
    h.role = 'agent';
    const res = await GET();
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ ...cost, limits: { minMinor: 100, maxMinor: 1_000_000_000 } });
    h.role = 'viewer';
    expect((await GET()).status).toBe(403);
  });

  it('lets only admins and owners change the limit', async () => {
    for (const role of ['viewer', 'agent']) { h.role = role; expect((await put({ monthlyCapMinor: 100 })).status).toBe(403); }
    expect(h.saved).toEqual([]);
    h.role = 'owner';
    expect((await put({ monthlyCapMinor: 100 })).status).toBe(200);
    expect((await put({ monthlyCapMinor: null })).status).toBe(200);
    const scope = { accountId: 'acct', userId: 'u-1', role: 'owner' };
    expect(h.saved).toEqual([[scope, 100], [scope, null]]);
  });

  it('refuses invalid bodies and large ones', async () => {
    for (const body of [{}, { monthlyCapMinor: 99 }, { monthlyCapMinor: 100.5 }, { monthlyCapMinor: 1_000_000_001 }, { monthlyCapMinor: '100' }, { monthlyCapMinor: 100, extra: 1 }, 'nope'])
      expect((await put(body)).status).toBe(400);
    expect((await put({ monthlyCapMinor: 100, pad: 'x'.repeat(1100) })).status).toBe(413);
    expect(h.saved).toEqual([]);
  });

  it('allows 20 changes a minute per member', async () => {
    h.limited = true;
    expect((await put({ monthlyCapMinor: 100 })).status).toBe(429);
    expect(h.limits).toEqual([['costCap:u-1', { limit: 20, windowMs: 60_000 }]]);
    expect(h.saved).toEqual([]);
  });
});
