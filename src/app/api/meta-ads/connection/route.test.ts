import { beforeEach, expect, it, vi } from 'vitest';

// Every plan feature is on here; the plan gates themselves are covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));
const h = vi.hoisted(() => ({
  enabled: true, role: 'admin', mutationOk: true, sessions: 0,
  calls: [] as unknown[], disconnected: { id: 'c1', status: 'disconnected' } as unknown, fail: null as unknown,
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions++;
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' };
  },
  assertMutation: async () => {
    if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
  },
}));
vi.mock('@/lib/meta-ads/config', () => ({ metaAdsConfig: () => (h.enabled ? { appId: '1' } : null) }));
vi.mock('@/lib/meta-ads/connection', async (original) => ({
  ...(await original<typeof import('@/lib/meta-ads/connection')>()),
  finishConnection: async (_a: unknown, input: unknown) => {
    h.calls.push(['finish', input]);
    return { id: 'c1', status: 'active' };
  },
  updateCapiSettings: async (_a: unknown, input: unknown, connectionId: string | null) => {
    h.calls.push(['capi', input, connectionId]);
    return { id: 'c1', status: 'active', capiEnabled: true };
  },
  disconnect: async (_a: unknown, connectionId: string | null) => {
    if (h.fail) throw h.fail;
    h.calls.push(['disconnect', connectionId]);
    return h.disconnected;
  },
}));

import { MetaAdsError } from '@/lib/meta-ads/connection';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { DELETE, PATCH } from './route';

const LOGIN = '44444444-4444-4444-8444-444444444444';
const patch = (body: unknown, query = '') => PATCH(new Request(`http://x/api/meta-ads/connection${query}`, { method: 'PATCH', body: JSON.stringify(body) }));
const del = (query = '') => DELETE(new Request(`http://x/api/meta-ads/connection${query}`, { method: 'DELETE' }));

beforeEach(() => {
  Object.assign(h, { enabled: true, role: 'admin', mutationOk: true, sessions: 0, calls: [], disconnected: { id: 'c1', status: 'disconnected' }, fail: null });
  __resetRateLimitForTests();
});

it('answers PATCH with 503 before anything else while disabled', async () => {
  h.enabled = false;
  expect((await patch({ adAccountId: '1', pageId: '2' })).status).toBe(503);
  expect(h.sessions).toBe(0);
  expect(h.calls).toEqual([]);
});

it('still lets an admin disconnect while disabled, behind the same session, mutation and role checks', async () => {
  h.enabled = false;
  expect((await del()).status).toBe(200);
  expect(h.calls).toEqual([['disconnect', null]]);
  h.mutationOk = false;
  expect((await del()).status).toBe(401);
  h.mutationOk = true;
  h.role = 'agent';
  expect((await del()).status).toBe(403);
  expect(h.calls).toEqual([['disconnect', null]]);
});

it('requires the mutation check and an admin', async () => {
  h.mutationOk = false;
  expect((await del()).status).toBe(401);
  h.mutationOk = true;
  h.role = 'agent';
  expect((await patch({ capiEnabled: true })).status).toBe(403);
  expect(h.calls).toEqual([]);
});

it('routes a finish and a CAPI update, and rejects anything else', async () => {
  expect((await patch({ adAccountId: '111', pageId: '222' })).status).toBe(200);
  expect((await patch({ capiEnabled: true, capiWhatsappConfigId: '33333333-3333-4333-8333-333333333333' })).status).toBe(200);
  expect(h.calls).toEqual([
    ['finish', { adAccountId: '111', pageId: '222' }],
    ['capi', { capiEnabled: true, capiWhatsappConfigId: '33333333-3333-4333-8333-333333333333' }, null],
  ]);
  for (const bad of [{}, { adAccountId: 'act_1', pageId: '2' }, { capiEnabled: 'yes' }, { capiWhatsappConfigId: 'x' }, { other: 1 }]) {
    const res = await patch(bad);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_request');
  }
});

it('passes on which login settings and a disconnect are for', async () => {
  for (const bad of ['?connectionId=', '?connectionId=x']) {
    expect((await patch({ capiEnabled: false }, bad)).status).toBe(400);
    expect((await del(bad)).status).toBe(400);
  }
  expect(h.calls).toEqual([]);
  expect((await patch({ capiEnabled: false }, `?connectionId=${LOGIN}`)).status).toBe(200);
  expect((await del(`?connectionId=${LOGIN}`)).status).toBe(200);
  expect(h.calls).toEqual([['capi', { capiEnabled: false }, LOGIN], ['disconnect', LOGIN]]);
});

it('disconnects, answers 404 when nothing is connected and 502 when Meta cannot revoke', async () => {
  expect((await del()).status).toBe(200);
  h.disconnected = null;
  expect((await del()).status).toBe(404);
  h.fail = new MetaAdsError('revoke_failed');
  const res = await del();
  expect(res.status).toBe(502);
  expect((await res.json()).error).toBe('revoke_failed');
});
