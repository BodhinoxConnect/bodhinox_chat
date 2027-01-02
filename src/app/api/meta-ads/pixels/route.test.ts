import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', calls: [] as unknown[][] }));
vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: 'u', accountId: 'a', role: h.role, sessionId: 's' }) }));
vi.mock('@/lib/meta-ads/create', async () => {
  const { MetaAdsError } = await import('@/lib/meta-ads/connection');
  return {
    listPixelsForAd: async (actor: { role: string }, adAccountId: string) => {
      h.calls.push([actor, adAccountId]);
      if (actor.role !== 'admin') throw new MetaAdsError('forbidden');
      if (adAccountId !== '555') throw new MetaAdsError('invalid_choice');
      return [{ id: '77', name: 'Shop', lastFiredAt: null }];
    },
  };
});
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = '?adAccountId=555') => GET(new Request(`http://x/api/meta-ads/pixels${query}`));
beforeEach(() => {
  Object.assign(h, { role: 'admin', calls: [] });
  __resetRateLimitForTests();
  for (const [k, v] of Object.entries({ AD_SALES_GOAL_ENABLED: 'true', META_ADS_ENABLED: 'true', META_ADS_MANAGE_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 's', META_ADS_LOGIN_CONFIG_ID: '2' })) vi.stubEnv(k, v);
});
afterEach(() => vi.unstubAllEnvs());

it('lists the pixels of the asked ad account, uncached', async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toContain('no-store');
  expect(await res.json()).toEqual({ pixels: [{ id: '77', name: 'Shop', lastFiredAt: null }] });
  expect(h.calls).toEqual([[{ userId: 'u', accountId: 'a', role: 'admin' }, '555']]);
});

it('refuses another ad account, a missing one and a member who is no admin', async () => {
  expect((await get('?adAccountId=556')).status).toBe(400);
  expect((await get('')).status).toBe(400);
  h.role = 'agent';
  expect((await get()).status).toBe(403);
});

it('does not exist while the switch is off, and answers 503 without ad management', async () => {
  vi.stubEnv('AD_SALES_GOAL_ENABLED', '');
  expect((await get()).status).toBe(404);
  vi.stubEnv('AD_SALES_GOAL_ENABLED', 'true');
  vi.stubEnv('META_ADS_MANAGE_ENABLED', '');
  expect((await get()).status).toBe(503);
  expect(h.calls).toEqual([]);
});
