import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const ID = '22222222-2222-4222-8222-22222222222b';
const h = vi.hoisted(() => ({ role: 'agent', sessions: 0, permissionDenied: false, saved: [] as unknown[][], calls: 0, status: null as unknown }));
const status = { cap_minor: 50_000, spent_minor: 8631, messages: 1, unpriced: 0, hit: null, unpriced_allowed: false, monthly_cap_minor: null, month_spent_minor: 8631 };

vi.mock('@/lib/auth/account', () => ({
  requireRole: async (minimum: AccountRole) => {
    h.sessions += 1;
    if (!hasMinRole(h.role as AccountRole, minimum)) throw Object.assign(new Error('Insufficient workspace role'), { status: 403 });
    return { accountId: 'acct', userId: 'u-1', role: h.role };
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/auth/permissions', () => ({
  requirePermission: async (_tenant: unknown, permission: string) => {
    expect(permission).toBe('campaigns.send');
    if (h.permissionDenied) throw Object.assign(new Error('off'), { status: 403 });
  },
}));
// The 21st write of a minute is refused, as the shared limiter does.
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (key: string, { limit }: { limit: number }) => { expect(key).toBe('costCap:u-1'); return { success: ++h.calls <= limit }; },
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/broadcasts/cost-cap', () => ({
  COST_CAP_LIMITS: { minMinor: 100, maxMinor: 1_000_000_000 },
  campaignCostStatus: async () => h.status,
  setCampaignCostCap: async (...args: unknown[]) => { h.saved.push(args); },
}));

import { GET, PATCH } from './route';

const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const url = `http://localhost/api/broadcasts/${ID}/cost-cap`;
const get = (id?: string) => GET(new Request(url), params(id));
const patch = (body: unknown, id?: string) => PATCH(new Request(url, { method: 'PATCH', body: JSON.stringify(body) }), params(id));
const scope = (role: string) => ({ accountId: 'acct', userId: 'u-1', role });

describe('/api/broadcasts/[id]/cost-cap', () => {
  beforeEach(() => {
    Object.assign(h, { role: 'agent', sessions: 0, permissionDenied: false, saved: [], calls: 0, status });
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('answers 404 before reading the session while the switch is off', async () => {
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect((await patch({ capMinor: null })).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it('shows any member amounts and counts only', async () => {
    h.role = 'viewer';
    const res = await get();
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual(status);
  });

  it("answers 404 for a malformed id and for another workspace's campaign", async () => {
    expect((await get('nope')).status).toBe(404);
    expect((await patch({ capMinor: null }, 'nope')).status).toBe(404);
    h.status = null;
    expect((await get()).status).toBe(404);
    expect(h.saved).toEqual([]);
  });

  it('needs an agent with campaigns.send to change the cap', async () => {
    h.role = 'viewer';
    expect((await patch({ capMinor: 100 })).status).toBe(403);
    h.role = 'agent'; h.permissionDenied = true;
    expect((await patch({ capMinor: 100 })).status).toBe(403);
    expect(h.saved).toEqual([]);
    h.permissionDenied = false;
    const res = await patch({ capMinor: 100 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(status);
    expect(h.saved).toEqual([[scope('agent'), ID, { capMinor: 100 }]]);
  });

  it('lets only an admin allow people without a price', async () => {
    expect((await patch({ capMinor: 100, allowUnpriced: true })).status).toBe(403);
    expect(h.saved).toEqual([]);
    h.role = 'admin';
    expect((await patch({ capMinor: 100, allowUnpriced: true })).status).toBe(200);
    expect(h.saved).toEqual([[scope('admin'), ID, { capMinor: 100, allowUnpriced: true }]]);
    // On its own it carries no cap, so a cap changed meanwhile is not put back.
    expect((await patch({ allowUnpriced: true })).status).toBe(200);
    expect(h.saved[1]).toEqual([scope('admin'), ID, { allowUnpriced: true }]);
  });

  it('refuses invalid bodies and large ones', async () => {
    for (const body of [{}, { capMinor: 99 }, { capMinor: 100.5 }, { capMinor: '100' }, { capMinor: 100, allowUnpriced: false }, { capMinor: 100, status: 'sending' }])
      expect((await patch(body)).status).toBe(400);
    expect((await patch({ capMinor: 100, pad: 'x'.repeat(1100) })).status).toBe(413);
    expect(h.saved).toEqual([]);
  });

  it('refuses the 21st change within a minute', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await patch({ capMinor: 100 })).status);
    expect(codes.filter((c) => c === 200)).toHaveLength(20);
    expect(codes.at(-1)).toBe(429);
  });
});
