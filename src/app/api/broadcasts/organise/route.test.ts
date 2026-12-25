import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const h = vi.hoisted(() => ({ role: 'agent', sessions: 0, limited: false, limits: [] as unknown[][], tenant: vi.fn(), calls: [] as unknown[][] }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async (minimum: AccountRole) => {
    h.sessions += 1;
    if (!hasMinRole(h.role as AccountRole, minimum)) throw Object.assign(new Error('Insufficient workspace role'), { status: 403 });
    return { accountId: 'acct', userId: 'u-1', role: h.role };
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: async (...args: unknown[]) => { h.calls.push(['permission', args[1]]); } }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tenant }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (...args: unknown[]) => { h.limits.push(args); return { success: !h.limited }; },
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/broadcasts/organise', async (original) => ({
  ...(await original<typeof import('@/lib/broadcasts/organise')>()),
  listCampaignLabels: async (_scope: unknown, ids: string[]) => { h.calls.push(['list', ids]); return { labels: [], by_campaign: {} }; },
  campaignIdsWithLabel: async (_scope: unknown, name: string) => { h.calls.push(['label', name]); return { ids: ['x'], capped: false }; },
  setBroadcastLabels: async (_scope: unknown, _id: string, names: string[]) => { h.calls.push(['set', names]); return names; },
  archiveBroadcast: async () => { h.calls.push(['archive']); },
  unarchiveBroadcast: async () => { h.calls.push(['unarchive']); },
}));

import { DELETE, POST } from '../[id]/archive/route';
import { PUT } from '../[id]/labels/route';
import { GET as ORDERS } from '../[id]/orders/route';
import { GET } from './route';

const id: string = randomUUID();
const at = (broadcastId = id) => ({ params: Promise.resolve({ id: broadcastId }) });
const url = `http://localhost/api/broadcasts/${id}`;
const list = (query = '') => GET(new Request(`http://localhost/api/broadcasts/organise${query}`));
const labels = (body: unknown, broadcastId = id) => PUT(new Request(`${url}/labels`, { method: 'PUT', body: JSON.stringify(body) }), at(broadcastId));
const archive = (broadcastId = id) => POST(new Request(`${url}/archive`, { method: 'POST' }), at(broadcastId));
const unarchive = (broadcastId = id) => DELETE(new Request(`${url}/archive`, { method: 'DELETE' }), at(broadcastId));
const orders = (broadcastId = id) => ORDERS(new Request(`${url}/orders`), at(broadcastId));

describe('campaign labels, archive and orders routes', () => {
  beforeEach(() => {
    Object.assign(h, { role: 'agent', sessions: 0, limited: false, limits: [], calls: [] });
    h.tenant.mockReset().mockResolvedValue(null);
    vi.stubEnv('CAMPAIGN_ORGANISE_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('all answer 404 before the session or the database while the switch is off', async () => {
    vi.stubEnv('CAMPAIGN_ORGANISE_ENABLED', '');
    for (const response of [await list(), await labels({ labels: [] }), await archive(), await unarchive(), await orders()]) {
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(h.sessions).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.tenant).not.toHaveBeenCalled();
  });

  it('lets a viewer read labels and nothing else', async () => {
    h.role = 'viewer';
    expect((await list()).status).toBe(200);
    for (const response of [await labels({ labels: [] }), await archive(), await unarchive(), await orders()]) expect(response.status).toBe(403);
    expect(h.calls).toEqual([['list', []]]);
  });

  it('reads the labels of up to 50 campaigns, and the campaigns of one label', async () => {
    const response = await list(`?ids=${id.toUpperCase()}&label=%20Big%20%20sale`);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ labels: [], by_campaign: {}, ids: ['x'], capped: false });
    expect(h.calls).toEqual([['list', [id]], ['label', 'Big sale']]);
    expect((await list('?ids=1')).status).toBe(400);
    expect((await list(`?ids=${Array.from({ length: 51 }, () => randomUUID()).join(',')}`)).status).toBe(400);
    expect((await list('?label=')).status).toBe(400);
    expect((await list(`?label=${'x'.repeat(41)}`)).status).toBe(400);
  });

  it('asks for campaigns.send and the write budget on every write', async () => {
    expect(await (await labels({ labels: ['VIP', 'vip'] })).json()).toEqual({ labels: ['VIP'] });
    expect(await (await archive()).json()).toEqual({ success: true, archived: true });
    expect(await (await unarchive()).json()).toEqual({ success: true, archived: false });
    expect(h.calls).toEqual([['permission', 'campaigns.send'], ['set', ['VIP']], ['permission', 'campaigns.send'], ['archive'], ['permission', 'campaigns.send'], ['unarchive']]);
    expect(h.limits).toEqual(Array(3).fill(['broadcasts:organise:u-1', { limit: 60, windowMs: 60_000 }]));
    h.limited = true;
    for (const response of [await labels({ labels: [] }), await archive(), await unarchive()]) expect(response.status).toBe(429);
  });

  it('refuses bad labels with 400 and an id that is no campaign with 404', async () => {
    const bad = await labels({ labels: ['x'.repeat(41)] });
    expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid_labels']);
    for (const response of [await labels({ labels: [] }, 'nope'), await archive('nope'), await unarchive('nope'), await orders('nope'), await orders()])
      expect(response.status).toBe(404);
  });
});
