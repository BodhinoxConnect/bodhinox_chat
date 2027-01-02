import { beforeEach, expect, it, vi } from 'vitest';

// Backlog 62: who may change the Pages of a login and the daily limit of a currency, and which bodies are taken.
const h = vi.hoisted(() => ({ role: 'admin', csrf: true }));
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => ({ userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' }),
    assertMutation: async () => { if (!h.csrf) throw new ForbiddenError(); },
  };
});
vi.mock('@/lib/meta-ads/config', async (original) => ({ ...(await original<typeof import('@/lib/meta-ads/config')>()), metaAdsConfig: () => ({}), metaAdsManageEnabled: () => true }));
vi.mock('@/lib/meta-ads/http', async (original) => ({ ...(await original<typeof import('@/lib/meta-ads/http')>()), requireMetaAdsPlan: async () => {} }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/meta-ads/create', () => ({ listAdPages: vi.fn(async () => []) }));
vi.mock('@/lib/meta-ads/pages', () => ({
  addPage: vi.fn(async () => []), removePage: vi.fn(async () => []), setPageCountry: vi.fn(async () => []), listAvailablePages: vi.fn(async () => []),
}));
vi.mock('@/lib/meta-ads/manage', async (original) => ({ ...(await original<typeof import('@/lib/meta-ads/manage')>()), setBudgetCap: vi.fn(async (_a: unknown, cap: unknown) => cap) }));

import { PUT } from '../manage/budget-cap/route';
import { listAdPages } from '@/lib/meta-ads/create';
import { setBudgetCap } from '@/lib/meta-ads/manage';
import { addPage, listAvailablePages, removePage, setPageCountry } from '@/lib/meta-ads/pages';
import { GET, POST } from './route';

const LOGIN = '33333333-3333-4333-8333-333333333333';
const post = async (body: unknown) => (await POST(new Request('http://x/api/meta-ads/pages', { method: 'POST', body: JSON.stringify(body) }))).status;
const get = async (query: string) => (await GET(new Request(`http://x/api/meta-ads/pages${query}`))).status;
const put = async (body: unknown) => (await PUT(new Request('http://x/api/meta-ads/manage/budget-cap', { method: 'PUT', body: JSON.stringify(body) }))).status;

beforeEach(() => { Object.assign(h, { role: 'admin', csrf: true }); vi.clearAllMocks(); });

it('adds, removes and sets the country of a Page; any other body is refused', async () => {
  expect([await post({ action: 'add', pageId: '5', connectionId: LOGIN }), await post({ action: 'remove', pageId: '5' }),
    await post({ action: 'country', pageId: '5', countryCode: '91' }), await post({ action: 'country', pageId: '5', countryCode: null })]).toEqual([200, 200, 200, 200]);
  expect(addPage).toHaveBeenCalledWith(expect.objectContaining({ role: 'admin' }), '5', LOGIN);
  expect(removePage).toHaveBeenCalledWith(expect.anything(), '5');
  expect(vi.mocked(setPageCountry).mock.calls.map(([, page, code]) => [page, code])).toEqual([['5', '91'], ['5', null]]);
  for (const body of [null, {}, { action: 'add' }, { action: 'add', pageId: 'x' }, { action: 'add', pageId: '5', connectionId: 'x' }, { action: 'country', pageId: '5' },
    { action: 'country', pageId: '5', countryCode: '+91' }, { action: 'country', pageId: '5', countryCode: '091' }]) expect(await post(body)).toBe(400);
});

it('changes nothing without the request token', async () => {
  h.csrf = false;
  expect([await post({ action: 'add', pageId: '5' }), await put({ maxDailyBudget: 1 })]).toEqual([403, 403]);
  expect(addPage).not.toHaveBeenCalled();
  expect(setBudgetCap).not.toHaveBeenCalled();
});

it('reads the Pages of the login that is asked for', async () => {
  expect([await get(''), await get('?adAccountId=7'), await get(`?available=1&connectionId=${LOGIN}`)]).toEqual([200, 200, 200]);
  expect(vi.mocked(listAdPages).mock.calls.map(([, adAccount]) => adAccount)).toEqual([null, '7']);
  expect(listAvailablePages).toHaveBeenCalledWith(expect.anything(), LOGIN);
  expect([await get('?adAccountId=x'), await get('?available=1&connectionId=x')]).toEqual([400, 400]);
});

it('takes the currency a daily limit is for', async () => {
  expect([await put({ maxDailyBudget: 5 }), await put({ maxDailyBudget: 5, currency: 'USD' }), await put({ maxDailyBudget: null, currency: null })]).toEqual([200, 200, 200]);
  expect(vi.mocked(setBudgetCap).mock.calls.map(([, cap, currency]) => [cap, currency])).toEqual([[5, undefined], [5, 'USD'], [null, null]]);
  expect(await put({ maxDailyBudget: 5, currency: 'usd' })).toBe(400);
  h.role = 'agent';
  expect(await put({ maxDailyBudget: 5 })).toBe(403);
});
