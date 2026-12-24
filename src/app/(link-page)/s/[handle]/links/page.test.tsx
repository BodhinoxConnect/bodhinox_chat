// The public link page (v2.4-e2): with LINK_PAGE_V2_ENABLED off exactly the old links; on, every link, Visit shop and
// featured product goes through /links/go/<key>, the grid and the web form block show only when the loader returns them.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../../../../messages/en.json';

const h = vi.hoisted(() => ({ load: vi.fn(), alone: vi.fn(), host: vi.fn() }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); }, useRouter: () => ({}), usePathname: () => '/' }));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  return {
    getTranslations: async (namespace: string) => createTranslator({ locale: 'en', messages: en, namespace: namespace as never }),
    getLocale: async () => 'en',
  };
});
vi.mock('@/lib/commerce/link-page', () => ({ loadPublicLinkPage: h.load }));
vi.mock('@/components/shop-public/load', () => ({ getStandaloneLinkPage: h.alone }));
vi.mock('@/lib/commerce/link-page-grid', () => ({ loadPublicExtrasTx: async () => ({ grid: [], formKey: null }) }));
vi.mock('@/lib/commerce/shop-page-host', () => ({ foreignPageHost: h.host }));
vi.mock('@/components/web-forms/public-web-form', () => ({ PublicWebForm: ({ formKey }: { formKey: string }) => <form data-form={formKey} /> }));
vi.mock('@/components/shop-public/product-card', () => ({
  buttonLabels: () => ({}), cardLabels: () => ({}),
  ProductGrid: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ProductCard: ({ product, trackedHref }: { product: { id: string }; trackedHref?: string }) => <a href={trackedHref ?? `/s/veda/p/${product.id}`}>card</a>,
}));

import { linkKey } from '@/lib/commerce/link-page-keys';
import ShopLinksPage, { generateMetadata } from './page';

const PRODUCT = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';
const base = {
  shop: { name: 'Veda', logoUrl: null, currency: 'INR', theme: { layout: {} } }, bio: null,
  links: [{ label: 'Menu', url: 'https://example.com/menu' }], products: [{ id: PRODUCT }],
};
const render = async () => renderToStaticMarkup(await ShopLinksPage({ params: Promise.resolve({ handle: 'veda' }) }));

beforeEach(() => {
  vi.stubEnv('APP_URL', 'https://app.example.test');
  h.host.mockResolvedValue(null);
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe('/s/<handle>/links', () => {
  it('switch off: the saved addresses directly, no grid or form, and no extras loaded', async () => {
    h.load.mockResolvedValue({ ...base, extras: { grid: [{ mediaId: '1', previewUrl: 'https://cdn.test/1.jpg', key: 't-1', external: true }], formKey: 'abcdefabcdef' } });
    const html = await render();
    expect(h.load).toHaveBeenCalledWith('veda', undefined);
    expect(html).toContain('href="https://example.com/menu"');
    expect(html).toContain('href="/s/veda"');
    expect(html).toContain(`href="/s/veda/p/${PRODUCT}"`);
    expect(html).not.toContain('/links/go/');
    expect(html).not.toContain('cdn.test');
    expect(html).not.toContain('data-form');
  });

  it('switch on: everything through the redirect, the grid and the form', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    h.load.mockResolvedValue({ ...base, extras: {
      grid: [{ mediaId: '1', previewUrl: 'https://cdn.test/1.jpg', key: 't-1', external: true }, { mediaId: '2', previewUrl: 'https://cdn.test/2.jpg', key: `p-${PRODUCT}`, external: false }],
      formKey: 'abcdefabcdef',
    } });
    const html = await render();
    expect(h.load.mock.calls[0][1]).toBeTypeOf('function');
    expect(html).toContain(`href="/s/veda/links/go/${linkKey('https://example.com/menu')}"`);
    expect(html).not.toContain('href="https://example.com/menu"');
    expect(html).toContain('href="/s/veda/links/go/shop"');
    expect(html).toContain(`href="/s/veda/links/go/p-${PRODUCT}"`);
    expect(html).toContain('href="/s/veda/links/go/t-1"');
    expect(html).toContain('alt="Instagram post 1"');
    expect(html).toContain('data-form="abcdefabcdef"');
  });

  it('switch on: no grid section when the loader hides a stale grid, and a button to the form on the shop\'s own address', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    h.host.mockResolvedValue('shop.veda.test');
    h.load.mockResolvedValue({ ...base, extras: { grid: [], formKey: 'abcdefabcdef' } });
    const html = await render();
    expect(html).not.toContain('grid-heading');
    expect(html).not.toContain('data-form');
    expect(html).toContain('href="https://app.example.test/f/abcdefabcdef"');
  });

  it('switch off: no shop is the plain 404 and the page without a shop is never asked for (fix-h)', async () => {
    h.load.mockResolvedValue(null);
    h.alone.mockResolvedValue({ ...base, standalone: true });
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(await generateMetadata({ params: Promise.resolve({ handle: 'veda' }) })).toEqual({ title: 'Links', description: undefined });
    expect(h.alone).not.toHaveBeenCalled();
  });

  it('switch on without a shop: the links through the redirect, no shop button, products or product link (fix-h)', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    h.load.mockResolvedValue(null);
    h.alone.mockResolvedValue({ ...base, bio: 'Hello', standalone: true, extras: { grid: [{ mediaId: '1', previewUrl: 'https://cdn.test/1.jpg', key: 't-1', external: true }], formKey: null } });
    const html = await render();
    expect(html).toContain(`href="/s/veda/links/go/${linkKey('https://example.com/menu')}"`);
    expect(html).toContain('href="/s/veda/links/go/t-1"');
    expect(html).not.toContain('Visit the shop');
    expect(html).not.toContain('/links/go/shop');
    expect(html).not.toContain('featured-heading');
    expect(html).not.toContain('/s/veda/p/');
    expect(await generateMetadata({ params: Promise.resolve({ handle: 'veda' }) })).toMatchObject({ description: 'Hello' });
    h.alone.mockResolvedValue(null);
    await expect(render()).rejects.toThrow('NOT_FOUND');
  });

  it('switch on: an open shop wins over the page without a shop (fix-h)', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    h.load.mockResolvedValue(base);
    h.alone.mockResolvedValue({ ...base, standalone: true });
    expect(await render()).toContain('href="/s/veda/links/go/shop"');
    expect(h.alone).not.toHaveBeenCalled();
  });
});
