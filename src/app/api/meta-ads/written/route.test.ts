import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}) }));
const h = vi.hoisted(() => ({ on: true, ads: true, mutationOk: true, sessions: 0, role: 'admin', calls: [] as unknown[][], picture: null as unknown }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => { h.sessions++; return { userId: '22222222-2222-4222-8222-222222222222', accountId: 'a', role: h.role }; },
  assertMutation: async () => { if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).UnauthorizedError(); },
}));
vi.mock('@/lib/meta-ads/config', () => ({ metaAdsConfig: () => (h.ads ? {} : null), adWrittenAdsEnabled: () => h.on }));
vi.mock('@/lib/meta-ads/written', () => {
  const call = (name: string, answer: () => unknown) => async (actor: { role: string }, ...rest: unknown[]) => {
    if (actor.role !== 'admin') throw new (await import('@/lib/meta-ads/connection')).MetaAdsError('forbidden');
    h.calls.push([name, ...rest]);
    return answer();
  };
  return { listWritten: call('list', () => []), openWritten: call('open', () => ({ id: 'w' })), deleteWritten: call('delete', () => undefined), addProductPhoto: call('photo', () => h.picture) };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { DELETE, GET } from './route';
import { POST } from './photo/route';

const get = (query = '') => GET(new Request(`http://x/api/meta-ads/written${query}`));
const remove = (query = '') => DELETE(new Request(`http://x/api/meta-ads/written${query}`, { method: 'DELETE' }));
const photo = (body: unknown) => POST(new Request('http://x/api/meta-ads/written/photo', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  Object.assign(h, { on: true, ads: true, mutationOk: true, sessions: 0, role: 'admin', calls: [], picture: { hash: 'h', url: null, preview: 'p' } });
  __resetRateLimitForTests();
});

it('answers 404 with the switch off and 503 without ads, before any session work', async () => {
  h.on = false;
  for (const res of [await get(), await remove('?id=w'), await photo({ id: 'w', adAccountId: '1' })]) expect(res.status).toBe(404);
  h.ads = false;
  for (const res of [await get(), await remove('?id=w'), await photo({ id: 'w', adAccountId: '1' })]) expect(res.status).toBe(503);
  expect([h.sessions, h.calls]).toEqual([0, []]);
});

it('lists, opens and deletes for admins, and checks the origin of a change', async () => {
  expect(await (await get()).json()).toEqual({ written: [] });
  expect(await (await get('?id=w')).json()).toEqual({ written: { id: 'w' } });
  expect((await remove('?id=w')).status).toBe(200);
  expect(h.calls).toEqual([['list'], ['open', 'w'], ['delete', 'w']]);
  h.calls = [];
  h.mutationOk = false;
  expect([(await remove('?id=w')).status, (await photo({ id: 'w', adAccountId: '1' })).status]).toEqual([401, 401]);
  Object.assign(h, { mutationOk: true, role: 'agent' });
  for (const res of [await get(), await get('?id=w'), await remove('?id=w'), await photo({ id: 'w', adAccountId: '1' })]) expect(res.status).toBe(403);
  expect(h.calls).toEqual([]);
});

it('takes a kept ad and an ad account for the photo, never an address', async () => {
  expect(await (await photo({ id: 'w', adAccountId: '1', url: 'https://elsewhere.test/a.png' })).json()).toEqual({ hash: 'h', url: null, preview: 'p' });
  expect(h.calls).toEqual([['photo', 'w', '1']]);
  for (const body of [null, {}, { id: 'w' }, { id: 1, adAccountId: '1' }]) expect((await photo(body)).status).toBe(400);
  h.picture = null;
  const res = await photo({ id: 'w', adAccountId: '1' });
  expect([res.status, await res.json()]).toEqual([422, { error: 'photo_unusable' }]);
});
