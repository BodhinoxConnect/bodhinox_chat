// The link page's click redirect (v2.4-e2): the switch, one kind of 404, only saved targets, what is not counted, and logs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolve: vi.fn(), limit: vi.fn(), host: vi.fn(), recorded: null as boolean | null }));
vi.mock('@/lib/commerce/link-page-analytics', () => ({ resolveLinkPageClick: h.resolve }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/commerce/shop-page-host', () => ({ foreignPageHost: h.host }));

import { linkKey } from '@/lib/commerce/link-page-keys';
import { GET } from './route';

const LINK = linkKey('https://example.com/menu');
const PRODUCT = 'p-0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';
const ACCOUNT = '5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari';
const get = (key: string, init: RequestInit = {}, handle = 'veda') => GET(
  new Request(`https://crm.test/s/${handle}/links/go/${key}?url=https://evil.example`, { headers: { 'user-agent': UA }, ...init }),
  { params: Promise.resolve({ handle, key }) });

beforeEach(() => {
  vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
  h.limit.mockResolvedValue({ success: true, limit: 600, remaining: 599, reset: 0 });
  h.host.mockResolvedValue(null);
  // Like the real one: asks `record` (with the workspace) only once the key resolved.
  h.resolve.mockImplementation(async (_handle: string, key: string, record: boolean | ((accountId: string) => Promise<boolean>)) => {
    const found = key === LINK ? { target: 'https://example.com/menu', internal: false }
      : key === PRODUCT ? { target: '/s/veda/p/tea', internal: true } : key === 'shop' ? { target: '/s/veda', internal: true } : null;
    h.recorded = found !== null && (typeof record === 'function' ? await record(ACCOUNT) : record);
    return found;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('GET /s/<handle>/links/go/<key>', () => {
  it('is 404 while the switch is off and for a malformed key or handle, without a lookup', async () => {
    for (const bad of ['l-123', 'https:%2F%2Fevil.example', '..', 'SHOP']) expect((await get(bad)).status, bad).toBe(404);
    expect((await get(LINK, {}, 'Bad Handle!')).status).toBe(404);
    vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
    expect((await get(LINK)).status).toBe(404);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('refuses an unknown key even with an address in the query (no open redirect)', async () => {
    const res = await get(linkKey('https://evil.example'));
    expect(res.status).toBe(404);
    expect(res.headers.get('location')).toBeNull();
    // Nothing resolved: no rate-limit row is written for an unknown key or shop.
    expect(h.limit).not.toHaveBeenCalled();
  });

  it('redirects a saved link to exactly its saved address, counted, with private headers', async () => {
    const res = await get(LINK);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.com/menu');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
    expect(h.recorded).toBe(true);
    expect(h.limit).toHaveBeenCalledWith(`linkPageClick:${ACCOUNT}`, { limit: 600, windowMs: 60_000 });
  });

  it('does not count a HEAD, a prefetch, a router prefetch or a robot, but still redirects', async () => {
    const cases: RequestInit[] = [
      { method: 'HEAD' }, { headers: { 'user-agent': UA, 'sec-purpose': 'prefetch;prerender' } }, { headers: { 'user-agent': UA, purpose: 'prefetch' } },
      { headers: { 'user-agent': UA, 'next-router-prefetch': '1' } }, { headers: { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' } },
    ];
    for (const init of cases) {
      h.resolve.mockClear();
      expect((await get(LINK, init)).status).toBe(302);
      expect(h.resolve).toHaveBeenCalledWith('veda', LINK, false);
    }
    expect(h.limit).not.toHaveBeenCalled();
  });

  it('redirects uncounted over the limit', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 600, remaining: 0, reset: 0 });
    expect((await get(LINK)).status).toBe(302);
    expect(h.recorded).toBe(false);
  });

  it('keeps shop pages relative, and short on the shop\'s own address', async () => {
    expect((await get(PRODUCT)).headers.get('location')).toBe('/s/veda/p/tea');
    h.host.mockResolvedValue('shop.veda.test');
    expect((await get(PRODUCT)).headers.get('location')).toBe('/p/tea');
    expect((await get('shop')).headers.get('location')).toBe('/');
    expect((await get(LINK)).headers.get('location')).toBe('https://example.com/menu');
  });

  it('answers 503 when the lookup fails and logs the category only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.resolve.mockRejectedValue(new TypeError(`boom ${LINK} veda`));
    const res = await get(LINK);
    expect(res.status).toBe(503);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('TypeError');
    expect(logged).not.toContain(LINK);
    expect(logged).not.toContain('veda');
    log.mockRestore();
  });
});
