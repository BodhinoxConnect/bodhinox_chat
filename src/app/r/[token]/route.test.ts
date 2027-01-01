import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const limiter = vi.hoisted(() => vi.fn<(key: string) => Promise<{ success: boolean }>>(async () => ({ success: true })));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: limiter,
}));
vi.mock('@/lib/broadcasts/clicks', () => ({ clickDestination: vi.fn(), recordClick: vi.fn(async () => 'https://shop.example/') }));
vi.mock('@/lib/flows/link-tracking', () => ({ flowClickDestination: vi.fn(), recordFlowClick: vi.fn() }));
import { clickDestination, recordClick } from '@/lib/broadcasts/clicks';
import { flowClickDestination, recordFlowClick } from '@/lib/flows/link-tracking';
import { GET } from './route';

async function keyFor(realIp: string): Promise<string> {
  limiter.mockClear();
  const response = await GET(new Request('https://app.test/r/tok', { headers: { 'x-real-ip': realIp, 'x-forwarded-for': '198.51.100.1, 192.0.2.50' } }),
    { params: Promise.resolve({ token: 'tok' }) });
  expect(response.status).toBe(302);
  return limiter.mock.calls[0][0];
}
afterEach(() => vi.unstubAllEnvs());

it('limits by X-Real-IP once RATE_LIMIT_REAL_IP_ENABLED is on, by the first forwarded hop until then', async () => {
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', '');
  expect([await keyFor('203.0.113.1'), await keyFor('203.0.113.2')]).toEqual(['click:tok:198.51.100.1', 'click:tok:198.51.100.1']);
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
  expect([await keyFor('203.0.113.1'), await keyFor('203.0.113.2')]).toEqual(['click:tok:203.0.113.1', 'click:tok:203.0.113.2']);
});

describe('device and country of a click (CLICK_DETAILS_ENABLED)', () => {
  const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari';
  const get = (headers: Record<string, string> = {}, method = 'GET') =>
    GET(new Request('https://app.test/r/tok', { method, headers: { 'user-agent': PHONE, 'x-real-ip': '203.0.113.7', ...headers } }), { params: Promise.resolve({ token: 'tok' }) });
  const noClick: [string, Record<string, string>, string?][] = [['a HEAD check', {}, 'HEAD'], ['a robot', { 'user-agent': 'Googlebot/2.1' }],
    ['a link preview', { 'user-agent': 'WhatsApp/2.24.1 A' }], ['a prefetch', { 'sec-purpose': 'prefetch;prerender' }]];
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CLICK_DETAILS_ENABLED', 'true');
    vi.stubEnv('GEO_COUNTRY_HEADER', '');
    vi.mocked(clickDestination).mockResolvedValue('https://shop.example/');
  });

  it.each(noClick)('redirects %s without counting it; with the switch off it counts as before', async (_name, headers, method) => {
    const response = await get(headers, method);
    expect([response.status, response.headers.get('location')]).toEqual([302, 'https://shop.example/']);
    expect(recordClick).not.toHaveBeenCalled();
    for (const off of ['', 'TRUE', '1', ' true']) {
      vi.stubEnv('CLICK_DETAILS_ENABLED', off);
      expect((await get(headers, method)).status).toBe(302);
      expect(recordClick).toHaveBeenLastCalledWith('tok', null, null);
    }
    expect(recordClick).toHaveBeenCalledTimes(4);
  });

  it('counts a flow link as before, also for a robot', async () => {
    vi.mocked(clickDestination).mockResolvedValue(null);
    vi.mocked(recordFlowClick).mockResolvedValue('https://flow.example/');
    expect((await get({ 'user-agent': 'Googlebot/2.1' })).headers.get('location')).toBe('https://flow.example/');
    expect(recordFlowClick).toHaveBeenCalledTimes(1);
    expect(flowClickDestination).not.toHaveBeenCalled();
  });

  it('takes the country only from the header the setting names, and passes on neither address nor browser text', async () => {
    const sent = { 'cf-ipcountry': 'IN', 'x-vercel-ip-country': 'IN', 'x-country': 'IN' };
    await get(sent);
    expect(recordClick).toHaveBeenLastCalledWith('tok', { device: 'mobile', country: null }, null);
    vi.stubEnv('GEO_COUNTRY_HEADER', 'x-edge-country');
    await get(sent);
    expect(recordClick).toHaveBeenLastCalledWith('tok', { device: 'mobile', country: null }, null);
    await get({ ...sent, 'x-edge-country': 'de' });
    expect(recordClick).toHaveBeenLastCalledWith('tok', { device: 'mobile', country: 'DE' }, null);
    await get({ 'x-edge-country': "DE'; --" });
    expect(recordClick).toHaveBeenLastCalledWith('tok', { device: 'mobile', country: null }, null);
  });
});
