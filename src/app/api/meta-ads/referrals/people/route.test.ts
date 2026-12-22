import { expect, it, vi } from 'vitest';

const list = vi.hoisted(() => vi.fn(async () => ({ people: [], nextCursor: null })));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: 'viewer', sessionId: 's' }),
}));
vi.mock('@/lib/meta-ads/config', async (orig) => ({ ...(await orig<typeof import('@/lib/meta-ads/config')>()), metaAdsConfig: () => null }));
vi.mock('@/lib/meta-ads/chat-leads', () => ({ listChatLeads: list }));

import { GET } from './route';

const get = (query = '') => GET(new Request(`http://x/api/meta-ads/referrals/people${query}`));

it('lists people from chat ads for any member, even while Meta ads are off', async () => {
  const res = await get('?adId=123&from=2026-12-01');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ people: [], nextCursor: null });
  expect(list).toHaveBeenCalledWith(
    { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'viewer' },
    expect.objectContaining({ adId: '123', from: '2026-12-01', to: null, cursor: null }),
  );
});

it('answers 400 to a bad filter without reading anything', async () => {
  list.mockClear();
  for (const query of ['?adId=abc', '?from=2026-02-31', '?to=yesterday', '?cursor=nope'])
    expect((await get(query)).status).toBe(400);
  expect(list).not.toHaveBeenCalled();
});
