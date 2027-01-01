// A shop's own web address in the proxy (v1.4-f): only that shop exists there; on the app's address nothing changes but the redirect.
import { readdirSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), enrollment: vi.fn(), mutation: vi.fn(), host: vi.fn(), handle: vi.fn(), links: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ resolveSession: mocks.resolve, resolveEnrollmentSession: mocks.enrollment, assertMutation: mocks.mutation }));
vi.mock('@/lib/commerce/shop-domain-lookup', () => ({ domainShop: mocks.host, handleDomain: mocks.handle, linkDomainAccount: mocks.links }));
import { APP_FOLDERS, STORE_PAGE_BURST } from '@/lib/commerce/shop-host-proxy';
import { proxy } from './proxy';

const TOKEN = 'A'.repeat(43);
const APP = 'app.bodhinox.test', SHOP = 'shop.brand.com';
let visitor = 0;
/** The server sees its own address in the URL; only the Host header names the site. */
const open = (host: string | null, path: string, { method = 'GET', ...headers }: Record<string, string> = {}) =>
  proxy(new NextRequest(`https://0.0.0.0:8080${path}`, { method, headers: { ...(host ? { host } : {}), 'x-forwarded-for': `198.51.100.${++visitor % 250}`, ...headers } }));
const marker = (response: Response) => response.headers.get('x-middleware-request-x-shop-domain');
const rewrite = (response: Response) => { const to = response.headers.get('x-middleware-rewrite'); return to && new URL(to).pathname + new URL(to).search; };
const passes = (response: Response) => response.headers.get('x-middleware-next') === '1';
const target = (response: Response) => response.headers.get('location');

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolve.mockResolvedValue({ userId: 'staff' });
  mocks.enrollment.mockResolvedValue(null);
  mocks.host.mockImplementation(async (host: string) => (host === SHOP ? { accountId: 'a1', handle: 'ayur' } : null));
  mocks.handle.mockImplementation(async (handle: string) => (handle === 'ayur' ? SHOP : null));
  vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
  vi.stubEnv('APP_URL', `https://${APP}`);
  vi.stubEnv('NODE_ENV', 'production');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('switch off', () => {
  it('treats every Host as today: no lookup, no redirect, no marker', async () => {
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    mocks.resolve.mockResolvedValue(null);
    for (const host of [APP, SHOP, 'unknown.test', '10.0.0.1', null]) {
      const page = await open(host, '/s/ayur/p/x', { 'x-shop-domain': SHOP });
      expect([page.status, passes(page), target(page), marker(page)], String(host)).toEqual([200, true, null, null]);
      expect((await open(host, '/dashboard')).status).toBe(307);
      expect((await open(host, '/login')).status).toBe(200);
    }
    expect(mocks.host).not.toHaveBeenCalled();
    expect(mocks.handle).not.toHaveBeenCalled();
  });
});

describe('on a shop’s own address', () => {
  it('shows the shop’s pages under short paths, with the marker set by us', async () => {
    for (const [path, to] of [['/', '/s/ayur'], ['/p/x?v=2', '/s/ayur/p/x?v=2'], ['/c/oils', '/s/ayur/c/oils'], ['/cart', '/s/ayur/cart'], ['/account/orders', '/s/ayur/account/orders'],
      [`/checkout/${TOKEN}`, `/s/ayur/checkout/${TOKEN}`], ['/sitemap.xml', '/s/ayur/sitemap.xml'], ['/old-oil', '/s/ayur/old-oil']]) {
      const response = await open('Shop.Brand.com:443', path, { 'x-shop-domain': 'evil.example' });
      expect([response.status, rewrite(response), marker(response)], path).toEqual([200, to, SHOP]);
      expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    }
  });

  it('names the shop for its pages, and never takes that name from the visitor', async () => {
    const named = (response: Response) => response.headers.get('x-middleware-request-x-shop-handle');
    expect(named(await open(SHOP, '/no/such/page', { 'x-shop-handle': 'other' }))).toBe('ayur');
    expect(named(await open(APP, '/s/plain/all', { 'x-shop-handle': 'other' }))).toBe('plain');
    mocks.resolve.mockResolvedValue(null);
    for (const path of ['/login', '/widget/frame/x', '/', '/dashboard']) {
      const response = await open(APP, path, { 'x-shop-handle': 'other', ...(path === '/dashboard' ? { cookie: '__Host-bnx_refresh=opaque' } : {}) });
      expect(named(response), path).toBeNull();
      const kept = response.headers.get('x-middleware-override-headers')?.split(',');
      expect(kept, path).toContain('host');
      expect(kept, path).not.toContain('x-shop-handle');
    }
  });

  it('leaves /f to the seller\'s redirects, except a web form address while WEB_FORMS_ENABLED is on (v2.4-f)', async () => {
    for (const path of ['/f', '/f/old-promo', '/f/abcdefghijkl']) expect(rewrite(await open(SHOP, path)), path).toBe(`/s/ayur${path}`);
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    expect((await open(SHOP, '/f/abcdefghijkl')).status).toBe(404);
    for (const path of ['/f', '/f/old-promo']) expect(rewrite(await open(SHOP, path)), path).toBe(`/s/ayur${path}`);
  });

  it('leaves every address under /u to the seller\'s redirects: the stop link of an SMS is on the app\'s own address only (v2.3-b)', async () => {
    for (const path of ['/u', '/u/old-promo', '/u/Ab3dE6gH9k', '/u/summersale']) expect(rewrite(await open(SHOP, path)), path).toBe(`/s/ayur${path}`);
    expect(passes(await open(APP, '/u/Ab3dE6gH9k'))).toBe(true);
  });

  it('leaves /tickets to the seller\'s redirects until CUSTOMER_TICKETS_ENABLED is on (v2.2-e)', async () => {
    for (const path of ['/tickets', '/tickets/summer-fair']) expect(rewrite(await open(SHOP, path)), path).toBe(`/s/ayur${path}`);
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    for (const path of ['/tickets', '/tickets/summer-fair']) expect((await open(SHOP, path)).status, path).toBe(404);
  });

  it('never serves the app, another shop or a private API, and never reads a staff session', async () => {
    const cookie = 'bnx_access=jwt; bnx_refresh=opaque; bnx_csrf=x';
    for (const path of ['/dashboard', '/login', '/signup', '/platform', '/platform/tenants', '/inbox', '/settings', '/shop/x', '/r/x', '/w/x', '/book/x', '/api', '/api/auth/login', '/api/auth/session',
      '/api/contacts', '/api/commerce/shop', '/api/platform/overview', '/api/health', '/api/webhooks/whatsapp', '/api/public/shop/download', '/api/public/store/other/live', '/api/public/store/ayur',
      '/api/v1/contacts', '/s/other/p/x', '/s/ayur-other', '/s', '/s/', '/account/api/me']) {
      for (const method of ['GET', 'POST']) {
        const response = await open(SHOP, path, { method, cookie });
        expect([response.status, response.headers.get('set-cookie'), rewrite(response)], `${method} ${path}`).toEqual([404, null, null]);
      }
    }
    expect((await open(SHOP, '/p/x', { method: 'POST', cookie })).status).toBe(404);
    for (const mock of [mocks.resolve, mocks.enrollment, mocks.mutation]) expect(mock).not.toHaveBeenCalled();
  });

  it('passes only the shop’s own public APIs, marked', async () => {
    for (const path of ['/api/public/store/ayur/session', `/api/public/shop/${TOKEN}/cart`, '/s/ayur/account/api/sign-out']) {
      const response = await open(SHOP, path, { method: 'POST', cookie: 'bnx_access=jwt', 'x-shop-domain': 'evil.example' });
      expect([response.status, passes(response), marker(response)], path).toEqual([200, true, SHOP]);
    }
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it('lets a browser crash report of the shop through, marked by us', async () => {
    const report = (host: string, method = 'POST') => open(host, '/api/ops/client-error', { method, 'x-shop-domain': 'evil.example' });
    const own = await report(SHOP);
    expect([own.status, passes(own), marker(own)]).toEqual([200, true, SHOP]);
    expect((await report(SHOP, 'GET')).status).toBe(404);
    const app = await report(APP);
    expect([app.status, passes(app), marker(app)]).toEqual([200, true, null]);
    expect((await open(SHOP, '/api/ops/other', { method: 'POST' })).status).toBe(404);
  });

  it('shortens a long address and never leaves the site', async () => {
    const response = await open(SHOP, '/s/ayur/p/x?a=1');
    expect([response.status, response.headers.get('cache-control')]).toEqual([308, 'private, max-age=300']);
    expect(target(response)).toMatch(/\/p\/x\?a=1$/);
    expect(new URL(target(await open(SHOP, '/s/ayur//evil.example/x'))!, `https://${SHOP}`).hostname).not.toBe('evil.example');
  });

  it('answers 404 for an unknown host and 503 when it cannot be looked up', async () => {
    for (const host of ['unknown.brand.com', '10.0.0.1', 'x', `${APP}.evil.com`]) expect((await open(host, '/')).status, host).toBe(404);
    mocks.host.mockRejectedValue(new Error('down'));
    const response = await open(SHOP, '/');
    expect([response.status, response.headers.get('retry-after'), response.headers.get('cache-control')]).toEqual([503, '30', 'no-store']);
  });

  it('has its own robots.txt, closed on staging', async () => {
    const live = await (await open(SHOP, '/robots.txt')).text();
    expect(live).toContain(`Sitemap: https://${SHOP}/sitemap.xml`);
    expect(live).toContain('Disallow: /checkout');
    vi.stubEnv('APP_ENV', 'staging');
    const staging = await open(SHOP, '/robots.txt');
    expect(staging.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await staging.text()).toBe('User-Agent: *\nDisallow: /\n');
    expect((await open(SHOP, '/')).headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  it('limits page views per visitor on both addresses', async () => {
    for (const [host, path, from] of [[SHOP, '/', '203.0.113.1'], [APP, '/s/plain', '203.0.113.2']]) {
      for (let i = 0; i < STORE_PAGE_BURST.limit; i++) expect((await open(host, path, { 'x-forwarded-for': from })).status).toBe(200);
      expect((await open(host, path, { 'x-forwarded-for': from })).status).toBe(429);
    }
  });
});

describe('on the app’s own address', () => {
  it('sends a page view to the shop’s address for five minutes', async () => {
    const views: Record<string, string>[] = [{}, { 'sec-fetch-dest': 'document' }];
    for (const headers of views) {
      const response = await open(APP, '/s/ayur/p/x?utm=1', headers);
      expect([response.status, target(response), response.headers.get('cache-control')]).toEqual([308, `https://${SHOP}/p/x?utm=1`, 'private, max-age=300']);
    }
    expect(target(await open(APP, '/s/ayur'))).toBe(`https://${SHOP}/`);
    expect(new URL(target(await open(APP, '/s/ayur//evil.example'))!).hostname).toBe(SHOP);
  });

  it('serves everything else here: in-page requests, the account API, shops without an address and a failed lookup', async () => {
    const requests: [string, Record<string, string>][] = [['/s/ayur/p/x', { 'sec-fetch-dest': 'empty' }], ['/s/ayur/account/api/me', {}], ['/s/plain/p/x', {}], ['/s/ayur/p/x', { method: 'POST' }]];
    for (const [path, headers] of requests) {
      const response = await open(APP, path, { ...headers, 'x-shop-domain': SHOP });
      expect([response.status, passes(response), marker(response)], path).toEqual([200, true, null]);
      // The client-sent marker is taken out of what the page sees.
      expect(response.headers.get('x-middleware-override-headers')?.split(',')).not.toContain('x-shop-domain');
      expect(response.headers.get('x-middleware-override-headers')).toContain('host');
    }
    mocks.handle.mockRejectedValue(new Error('down'));
    expect((await open(APP, '/s/ayur/p/x')).status).toBe(200);
    const api = await open(APP, '/api/public/store/ayur/session', { method: 'POST', 'x-shop-domain': SHOP });
    expect(api.headers.get('x-middleware-override-headers')?.split(',')).not.toContain('x-shop-domain');
    expect(api.headers.get('x-middleware-override-headers')).toContain('host');
  });

  it('keeps the dashboard, sign-in and the health check as they were', async () => {
    mocks.resolve.mockResolvedValue(null);
    for (const host of [APP, 'web.up.railway.app', null]) {
      expect((await open(host, '/dashboard')).status).toBe(307);
      expect((await open(host, '/login')).status).toBe(200);
    }
    expect((await open('healthcheck.railway.app', '/api/health')).status).toBe(200);
    expect(mocks.host).not.toHaveBeenCalled();
  });
});

it('knows every top-level address of the app', () => {
  const folders = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())
    .flatMap((e) => (e.name.startsWith('(') ? folders(`${dir}/${e.name}`) : e.name.startsWith('_') ? [] : [e.name]));
  const present = folders('src/app');
  expect(present.filter((name) => !APP_FOLDERS.has(name))).toEqual([]);
  // manifest.webmanifest comes from a file (src/app/manifest.ts), not a folder.
  expect([...APP_FOLDERS].filter((name) => !present.includes(name) && name !== 'manifest.webmanifest')).toEqual([]);
});

describe('on the own address of tracked links (backlog 87)', () => {
  const LINKS = 'links.brand.com', LINK = '/r/0123456789abcdef0123456789abcdef';
  beforeEach(() => {
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', 'true');
    mocks.links.mockImplementation(async (host: string) => (host === LINKS ? 'a1' : null));
  });

  it.each([['on', 'true'], ['off', '']])('has tracked links and nothing else, with the shop switch %s', async (_name, shop) => {
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', shop);
    for (const path of [LINK, '/c/ABC2345', '/c/abc2345?p=/menu']) {
      const response = await open('Links.Brand.com:443', path);
      expect([response.status, passes(response)], path).toEqual([200, true]);
      expect((await open(LINKS, path, { method: 'POST' })).status).toBe(404);
      expect((await open('unknown.test', path)).status).toBe(404);
    }
    for (const path of ['/', '/login', '/dashboard', '/robots.txt', '/s/ayur', '/f/abcdefghijkl', '/r', '/c/', '/c/a/b', '/r/..%2Flogin', '/api/health', '/api/auth/session', '/api/link-domain', '//evil.example'])
      expect((await open(LINKS, path, { cookie: '__Host-bnx_refresh=opaque' })).status, path).toBe(404);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it.each([['links', 'LINK_CUSTOM_DOMAIN_ENABLED'], ['shop', 'SHOP_CUSTOM_DOMAIN_ENABLED']])('keeps printed QR codes with the short address open while the %s switch is on', async (_name, on) => {
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', '');
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    vi.stubEnv(on, 'true');
    expect((await open('go.short-links.com', '/c/ABC2345')).status).toBe(404);
    vi.stubEnv('CHAT_LINK_BASE_URL', 'https://go.short-links.com');
    for (const path of ['/c/ABC2345', LINK]) {
      const response = await open('Go.Short-Links.com:443', path);
      expect([response.status, passes(response)], path).toEqual([200, true]);
    }
  });

  it('is an unknown name while only the shop switch is on', async () => {
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', '');
    for (const path of [LINK, '/c/ABC2345']) expect((await open(LINKS, path)).status, path).toBe(404);
    expect(mocks.links).not.toHaveBeenCalled();
  });

  // What the runbook says about links already sent once the links' switch is off, or after going back (same rules there).
  it('opens sent links with the switch off only without the shop switch, or as one of the app’s names', async () => {
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', '');
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    expect((await open(LINKS, LINK)).status).toBe(200);
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
    expect((await open(LINKS, LINK)).status).toBe(404);
    vi.stubEnv('SHOP_APP_HOSTS', LINKS);
    expect((await open(LINKS, LINK)).status).toBe(200);
  });

  it('leaves the app and the shops as they are', async () => {
    expect((await open(APP, LINK)).status).toBe(200);
    expect((await open(SHOP, LINK)).status).toBe(404);
    expect(rewrite(await open(SHOP, '/c/oils'))).toBe('/s/ayur/c/oils');
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    const page = await open(APP, '/s/ayur/p/x');
    expect([page.status, passes(page), target(page)]).toEqual([200, true, null]);
  });

  it('answers 503 when the address cannot be looked up, and looks nothing up with both switches off', async () => {
    mocks.links.mockRejectedValue(new Error('down'));
    expect((await open(LINKS, LINK)).status).toBe(503);
    mocks.links.mockClear();
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', '');
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    expect((await open(LINKS, LINK)).status).toBe(200);
    expect(mocks.links).not.toHaveBeenCalled();
  });
});
