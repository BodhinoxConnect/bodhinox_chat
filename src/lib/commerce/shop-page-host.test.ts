// v1.4-f: what the pages themselves check, for paths such as /s/<shop>/x.png that skip the proxy (its matcher leaves out image
// extensions, see src/proxy.ts).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ headers: vi.fn(), shop: vi.fn(), redirect: vi.fn(), resolve: vi.fn() }));
vi.mock('next/headers', () => ({ headers: h.headers }));
vi.mock('./shop-domain-lookup', () => ({ domainShop: h.shop, handleDomain: vi.fn() }));
vi.mock('./shop-redirects', () => ({ resolveShopRedirect: h.redirect }));
vi.mock('next/navigation', async (original) => ({ ...(await original<object>()), notFound: () => { throw new Error('404'); }, permanentRedirect: (to: string) => { throw new Error(`308 ${to}`); } }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key, getLocale: async () => 'en' }));
vi.mock('@/app/(dashboard)/dashboard-shell', () => ({ DashboardShell: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.resolve }), getAuthPrisma: vi.fn(), getPrisma: vi.fn() }));

import DashboardLayout from '@/app/(dashboard)/layout';
import NotFound from '@/app/not-found';
import { config } from '@/proxy';
import { loadShopGate } from './public-shop';
import { notFoundOrRedirect } from './shop-not-found';
import { foreignPageHost, shopShownHere } from './shop-page-host';

const APP = 'app.bodhinox.test', SHOP = 'shop.brand.com';
/** A request that skipped the proxy: the client's own marker header is still there. */
const on = (host: string | null) => h.headers.mockResolvedValue(new Headers({ 'x-shop-domain': SHOP, ...(host ? { host } : {}) }));

beforeEach(() => {
  h.headers.mockReset();
  h.shop.mockReset().mockImplementation(async (host: string) => (host === SHOP ? { accountId: 'a1', handle: 'ayur' } : null));
  h.redirect.mockReset().mockResolvedValue({ location: '/s/other/new', permanent: true });
  h.resolve.mockReset().mockResolvedValue([]);
  vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
  vi.stubEnv('APP_URL', `https://${APP}`);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('pages reached without the proxy', () => {
  it('is why this check exists: the matcher leaves image extensions out', () => {
    const matcher = new RegExp(`^${config.matcher[1]}$`);
    expect(['/s/other/x.png', '/dashboard/x.png', '/dashboard'].map((path) => matcher.test(path))).toEqual([false, false, true]);
  });

  it('shows only the shop of the address, every shop on the app’s own, and none on an unknown host', async () => {
    const cases: [string | null, string[]][] = [[SHOP, ['ayur']], [`${SHOP.toUpperCase()}:443`, ['ayur']], [APP, ['ayur', 'other']], [null, ['ayur', 'other']], ['unknown.brand.com', []], ['10.0.0.1', []]];
    for (const [host, shown] of cases) {
      on(host);
      for (const handle of ['ayur', 'other']) expect(await shopShownHere(handle), `${host} ${handle}`).toBe(shown.includes(handle));
    }
  });

  it('answers as if the other shop did not exist, before it is looked up', async () => {
    on(SHOP);
    expect(await loadShopGate('other')).toBeNull();
    expect(h.resolve).not.toHaveBeenCalled();
    await loadShopGate('ayur');
    expect(h.resolve).toHaveBeenCalledTimes(1);
    await expect(notFoundOrRedirect('other', '/x.png', {})).rejects.toThrow('404');
    expect(h.redirect).not.toHaveBeenCalled();
    on(APP);
    await expect(notFoundOrRedirect('other', '/x.png', {})).rejects.toThrow('308 /s/other/new');
  });

  it('keeps the dashboard, and a link to it, off a shop’s address', async () => {
    on(SHOP);
    await expect(DashboardLayout({ children: null })).rejects.toThrow('404');
    expect(renderToStaticMarkup(await NotFound())).toContain('notFoundTitle');
    expect(renderToStaticMarkup(await NotFound())).not.toContain('/dashboard');
    on(APP);
    await expect(DashboardLayout({ children: null })).resolves.toBeTruthy();
    expect(renderToStaticMarkup(await NotFound())).toContain('/dashboard');
  });

  it('never looks at the request while the switch is off', async () => {
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    on(SHOP);
    expect([await foreignPageHost(), await shopShownHere('other')]).toEqual([null, true]);
    await DashboardLayout({ children: null });
    expect(renderToStaticMarkup(await NotFound())).toContain('/dashboard');
    expect(h.headers).not.toHaveBeenCalled();
    expect(h.shop).not.toHaveBeenCalled();
  });
});
