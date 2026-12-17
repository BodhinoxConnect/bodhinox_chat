// v1.4-g: the tab title, icon and description of the pages a buyer opens, branded and not, and that nothing here can break a page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', CONTACT = '22222222-2222-4222-8222-222222222222';
const MEDIA = '3f0f6a0e-6f0a-4c52-9a55-0f6f6c7d1a11', TOKEN = 'a'.repeat(43);
const h = vi.hoisted(() => ({ query: vi.fn(), resolve: vi.fn(), tenants: [] as string[], allowed: true, gate: null as unknown, ip: '203.0.113.1' }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': h.ip }) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.resolve }), getPrisma: vi.fn(), getAuthPrisma: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (ctx: { accountId: string }, fn: (tx: unknown) => unknown) => { h.tenants.push(ctx.accountId); return fn({ $queryRaw: h.query }); } }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), getEntitlements: async () => ({ features: { shop_unbranded: h.allowed } }) }));
vi.mock('next-intl/server', () => ({ getTranslations: async (ns: string) => (key: string) => `${ns}.${key}` }));
vi.mock('@/components/shop-public/shop-frame', () => ({ ShopFrame: () => null }));
vi.mock('@/components/shop-public/load', () => ({ getShopGate: async () => h.gate }));

import { generateMetadata as orderMetadata } from '@/app/shop/[token]/layout';
import { generateMetadata as shopMetadata } from '@/app/s/[handle]/layout';
import { generateMetadata as unsubscribeMetadata } from '@/app/unsubscribe/[handle]/page';
import { unsubscribeToken } from './email-send';
import { STORE_PAGE_BURST } from './shop-host-proxy';

const order = (token = TOKEN) => orderMetadata({ params: Promise.resolve({ token }) });
const unsubscribe = (t?: unknown) => unsubscribeMetadata({ params: Promise.resolve({ handle: 'somebody-else' }), searchParams: Promise.resolve({ t } as { t?: string }) });
const PRIVATE = { robots: { index: false, follow: false }, referrer: 'no-referrer' };
const logo = `/api/public/store/veda/media/${MEDIA}`;

beforeEach(() => {
  vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', 'true');
  vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(64));
  h.allowed = true; h.tenants.length = 0;
  h.resolve.mockReset().mockResolvedValue([{ account_id: ACCOUNT }]);
  h.query.mockReset().mockResolvedValue([{ hide_branding: true, handle: 'veda', published: true, theme: { logo: `media:${MEDIA}` } }]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('an order link', () => {
  it('drops the Bodhinox title, icon and description when unbranded, and keeps the title generic', async () => {
    expect(await order()).toEqual({ title: { absolute: 'Storefront.metaTitle' }, description: null, icons: { icon: logo } });
    expect(h.tenants).toEqual([ACCOUNT]);
  });

  it('is as today when the shop shows the name, or the plan lost the feature', async () => {
    h.query.mockResolvedValue([{ hide_branding: false }]);
    expect(await order()).toEqual({});
    h.query.mockResolvedValue([{ hide_branding: true, handle: 'veda', published: true, theme: {} }]);
    h.allowed = false;
    expect(await order()).toEqual({});
  });

  it('has a plain title and icon when the link is unknown, expired, revoked or malformed', async () => {
    const plain = { title: { absolute: 'Storefront.metaTitle' }, description: null, icons: { icon: '/shop-icon.svg' } };
    h.resolve.mockResolvedValue([]);
    expect(await order()).toEqual(plain);
    h.resolve.mockClear();
    expect(await order('not-a-token')).toEqual(plain);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.tenants).toEqual([]);
  });

  it('asks the database nothing once one client is over the limit, and the page still opens', async () => {
    h.ip = '203.0.113.9';
    for (let i = 0; i < STORE_PAGE_BURST.limit; i++) await order();
    expect(h.resolve).toHaveBeenCalledTimes(STORE_PAGE_BURST.limit);
    h.resolve.mockClear(); h.tenants.length = 0;
    expect(await order()).toEqual({});
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.tenants).toEqual([]);
    h.ip = '203.0.113.1';
    expect(await order()).toMatchObject({ icons: { icon: logo } });
  });

  it('asks the database nothing with the switch off', async () => {
    vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', 'TRUE');
    expect(await order()).toEqual({});
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.tenants).toEqual([]);
  });

  it('stays branded when the lookup fails, and logs a code without the token', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.resolve.mockRejectedValue(new Error(`down ${TOKEN}`));
    expect(await order()).toEqual({});
    expect(log.mock.calls).toEqual([['[shop-branding] order_link_failed']]);
  });
});

describe('the unsubscribe page', () => {
  it('takes the workspace from the signed token, never from the handle', async () => {
    expect(await unsubscribe(unsubscribeToken(ACCOUNT, CONTACT))).toEqual({ ...PRIVATE, title: { absolute: 'ShopPublic.unsubscribe.title' }, description: null, icons: { icon: logo } });
    expect(h.tenants).toEqual([ACCOUNT]);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('is as today for a forged, missing or repeated token, a failure and the switch off', async () => {
    const good = unsubscribeToken(ACCOUNT, CONTACT);
    for (const t of [`${good.slice(0, -2)}xx`, undefined, [good, good]]) expect(await unsubscribe(t)).toEqual(PRIVATE);
    expect(h.tenants).toEqual([]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.query.mockRejectedValue(new Error('down'));
    expect(await unsubscribe(good)).toEqual(PRIVATE);
    h.tenants.length = 0;
    vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', '');
    expect(await unsubscribe(good)).toEqual(PRIVATE);
    expect(h.tenants).toEqual([]);
  });
});

describe('the public shop', () => {
  const theme = { logo: `media:${MEDIA}`, headline: 'Herbs', subheadline: null };
  const shop = { handle: 'veda', name: 'Veda Herbs', theme, logoUrl: logo, bannerUrl: null };
  const metadata = () => shopMetadata({ params: Promise.resolve({ handle: 'veda' }) });

  it('is as today when branded', async () => {
    h.gate = { state: 'open', shop: { ...shop, theme: { ...theme, logo: null }, logoUrl: null } };
    expect((await metadata()).icons).toBeUndefined();
    h.gate = { state: 'open', shop: { ...shop, logoUrl: 'https://cdn.example.com/l.png' } };
    expect((await metadata()).icons).toEqual({ icon: 'https://cdn.example.com/l.png' });
    h.gate = { state: 'password', shop };
    expect(await metadata()).toEqual({ title: { absolute: 'Veda Herbs' }, robots: { index: false, follow: false } });
  });

  it('always has its own icon and title when unbranded, open and locked', async () => {
    h.gate = { state: 'open', shop: { ...shop, unbranded: true } };
    expect(await metadata()).toMatchObject({ title: { absolute: 'Veda Herbs', template: '%s | Veda Herbs' }, description: 'Herbs', icons: { icon: logo } });
    // An outside logo stays in the header but is never the icon.
    h.gate = { state: 'open', shop: { ...shop, unbranded: true, theme: { ...theme, logo: 'https://cdn.example.com/l.png' }, logoUrl: 'https://cdn.example.com/l.png' } };
    expect((await metadata()).icons).toEqual({ icon: '/shop-icon.svg' });
    h.gate = { state: 'coming_soon', shop: { ...shop, unbranded: true } };
    expect(await metadata()).toEqual({ title: { absolute: 'Veda Herbs' }, robots: { index: false, follow: false }, description: null, icons: { icon: logo } });
  });
});
