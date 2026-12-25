import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ account: vi.fn(), byAd: vi.fn() }));
vi.mock('@/lib/auth/account', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/account')>()), getCurrentAccount: h.account }));
vi.mock('@/lib/meta-ads/leads', async (orig) => ({ ...(await orig<typeof import('@/lib/meta-ads/leads')>()), listLeadsByAd: h.byAd }));

import { GET } from './route';

const get = (qs = '') => GET(new Request(`http://localhost/api/meta-ads/leads/by-ad${qs}`));
const enableMeta = () => {
  for (const [k, v] of Object.entries({ META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 's', META_ADS_LOGIN_CONFIG_ID: '2' })) vi.stubEnv(k, v);
};

beforeEach(() => {
  vi.clearAllMocks();
  h.account.mockResolvedValue({ accountId: ACCOUNT, userId: USER, role: 'agent' });
  h.byAd.mockResolvedValue([]);
  vi.stubEnv('AD_LEAD_FOLLOWUP_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

it('answers 404 while the switch is off and 503 while Meta ads are not configured, before any read', async () => {
  expect((await get()).status).toBe(503);
  enableMeta();
  vi.stubEnv('AD_LEAD_FOLLOWUP_ENABLED', '');
  expect((await get()).status).toBe(404);
  expect(h.account).not.toHaveBeenCalled();
  expect(h.byAd).not.toHaveBeenCalled();
});

it('gives any member the leads per ad, with a checked filter', async () => {
  enableMeta();
  const res = await get('?formId=555&from=2027-01-01');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ads: [] });
  expect(h.byAd).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, role: 'agent' }), expect.objectContaining({ formId: '555', from: '2027-01-01' }));
  expect((await get('?from=2027-02-31')).status).toBe(400);
});
