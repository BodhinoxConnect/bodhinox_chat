// The public link page (v2.4-e2): with LINK_PAGE_V2_ENABLED off exactly the old links; on, every link, Visit shop and
// featured product goes through /links/go/<key>, the grid and the web form block show only when the loader returns them.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../../../../messages/en.json';

const h = vi.hoisted(() => ({ load: vi.fn(), alone: vi.fn(), host: vi.fn(), preview: vi.fn() }));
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
vi.mock('@/lib/commerce/shop-preview-visit', () => ({ previewVisit: h.preview }));
vi.mock('@/components/web-forms/public-web-form', () => ({ PublicWebForm: ({ formKey }: { formKey: string }) => <form data-form={formKey} /> }));
vi.mock('@/components/shop-public/product-card', () => ({
  buttonLabels: () => ({}), cardLabels: () => ({}),
  ProductGrid: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ProductCard: ({ product, trackedHref }: { product: { id: string }; trackedHref?: string }) => <a href={trackedHref ?? `/s/veda/p/${product.id}`}>card</a>,
}));

import type { ResolvedMetadata } from 'next';
import { linkKey } from '@/lib/commerce/link-page-keys';
import ShopLinksPage, { generateMetadata } from './page';

const PRODUCT = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';
const base = {
  shop: { name: 'Veda', logoUrl: null, currency: 'INR', theme: { layout: {} } }, bio: null,
  links: [{ label: 'Menu', url: 'https://example.com/menu' }], products: [{ id: PRODUCT }],
};
const NONE = { image: null, seo_title: null, seo_description: null };
/** What the shop's layout says, as Next hands it on. */
const LAYOUT = { openGraph: { type: 'website', siteName: 'Veda', title: 'Veda', description: 'Teas', images: ['https://app.example.test/banner'] },
  twitter: { card: 'summary_large_image', title: 'Veda', description: 'Teas', images: ['https://app.example.test/banner'] } };
const metadata = (parent: object = LAYOUT) => generateMetadata({ params: Promise.resolve({ handle: 'veda' }) }, Promise.resolve(parent as unknown as ResolvedMetadata));
const render = async () => renderToStaticMarkup(await ShopLinksPage({ params: Promise.resolve({ handle: 'veda' }) }));

beforeEach(() => {
  vi.stubEnv('APP_URL', 'https://app.example.test');
  h.host.mockResolvedValue(null);
  h.preview.mockResolvedValue(null);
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

  it('draws the chosen look and the video behind the page only when the loader gives them (backlog 297)', async () => {
    const { resolveTheme } = await import('@/lib/commerce/shop-templates');
    const shop = { ...base.shop, handle: 'veda', theme: resolveTheme('wellness', {}) };
    h.load.mockResolvedValue({ ...base, shop, products: [] });
    const usual = await render();
    expect(usual).toContain('border-[var(--shop-primary)]');
    expect(usual).not.toContain('isolate');
    h.load.mockResolvedValue({ ...base, shop, products: [], design: { buttons: 'hard', video: null, phones: false } });
    const hard = await render();
    expect(hard).toContain('border-2 border-[var(--shop-text)]');
    expect(hard).not.toContain('isolate');
    expect(hard).not.toContain('--link-edge');
    h.load.mockResolvedValue({ ...base, shop, products: [], design: { buttons: 'shadow', video: null, phones: false } });
    expect(await render()).toMatch(/<ul [^>]*style="--link-edge:#[0-9a-f]{6}"/);
    h.load.mockResolvedValue({ ...base, shop, products: [], design: { buttons: null, video: '/api/public/store/veda/media/x', phones: false } });
    const film = await render();
    expect(film).toContain('border border-[var(--shop-primary)]');
    expect(film).toMatch(/style="[^"]*--shop-text:#ffffff[^"]*background:#1c1c1c/);
    // On phones only when the owner allows it.
    const phones = async () => ((await ShopLinksPage({ params: Promise.resolve({ handle: 'veda' }) })).props as { phones?: boolean }).phones;
    expect(await phones()).toBe(false);
    h.load.mockResolvedValue({ ...base, shop, products: [], design: { buttons: null, video: '/api/public/store/veda/media/x', phones: true } });
    expect(await phones()).toBe(true);
    // The video is asked for by the browser, and only once it may play.
    expect(film).not.toContain('<video');
  });

  it('switch off: no shop is the plain 404 and the page without a shop is never asked for (fix-h)', async () => {
    h.load.mockResolvedValue(null);
    h.alone.mockResolvedValue({ ...base, standalone: true });
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(await metadata()).toEqual({ title: 'Links', description: undefined });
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
    expect(await metadata()).toMatchObject({ description: 'Hello' });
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

  it('shows the gallery in its order, pictures lazily and videos without starting them (backlog 302)', async () => {
    const url = (n: number) => `/api/public/store/veda/media/0b6f8a3e-1d2c-4b5a-9e8f-00000000000${n}`;
    const item = (n: number, kind: string, alt: string | null = null) => ({ id: `0b6f8a3e-1d2c-4b5a-9e8f-00000000000${n}`, kind, alt, url: url(n) });
    h.load.mockResolvedValue({ ...base, gallery: [item(1, 'image', 'Red <b>tea</b>'), item(2, 'image'), item(3, 'image'), item(4, 'video', 'Brewing'), item(5, 'video')] });
    const html = await render();
    expect(html).toContain('id="gallery-heading"');
    expect([...html.matchAll(/<li class="(col-span-2)"|<li><figure>/g)].map((m) => m[1] ?? 'half')).toEqual(['half', 'half', 'col-span-2', 'col-span-2', 'col-span-2']);
    expect([1, 2, 3, 4, 5].map((n) => html.indexOf(`src="${url(n)}`))).toEqual([1, 2, 3, 4, 5].map((n) => html.indexOf(`src="${url(n)}`)).sort((a, b) => a - b));
    expect(html).toContain('alt="Red &lt;b&gt;tea&lt;/b&gt;"');
    expect(html).toContain('alt="Picture 2"');
    expect(html.match(/<img [^>]*loading="lazy"/g)).toHaveLength(3);
    const videos = html.match(/<video[^>]*>/g)!;
    expect(videos).toHaveLength(2);
    for (const v of videos) { expect(v).toMatch(/controls/); expect(v).toMatch(/playsinline/i); expect(v).toContain('preload="metadata"'); expect(v).not.toMatch(/autoplay/i); }
    expect(videos[0]).toContain('aria-label="Brewing"');
    expect(videos[1]).toContain('aria-label="Video 5"');
    for (const gallery of [undefined, []]) { h.load.mockResolvedValue({ ...base, gallery }); expect(await render()).not.toContain('gallery-heading'); }
  });

  it('says exactly what it did before while no own title, description or picture is set (backlog 307)', async () => {
    h.load.mockResolvedValue({ ...base, bio: 'Hello', listing: NONE });
    expect(await metadata()).toEqual({ title: 'Links', description: 'Hello' });
  });

  it('announces the own title, description and picture, for shared links too, and leaves robots to the layout (backlog 307)', async () => {
    h.load.mockResolvedValue({ ...base, bio: 'Hello', listing: { image: `media:${PRODUCT}`, seo_title: 'Tea links', seo_description: 'All our teas' } });
    const picture = `https://app.example.test/api/public/store/veda/media/${PRODUCT}`, url = 'https://app.example.test/s/veda/links';
    const meta = await metadata();
    expect(meta).toEqual({
      title: { absolute: 'Tea links | Veda' }, description: 'All our teas', alternates: { canonical: url },
      openGraph: { type: 'website', siteName: 'Veda', title: 'Tea links', description: 'All our teas', images: picture, url },
      twitter: { card: 'summary_large_image', title: 'Tea links', description: 'All our teas', images: picture },
    });
    expect(meta).not.toHaveProperty('robots');
  });

  it('keeps what the shop says for every field left empty (backlog 307)', async () => {
    h.load.mockResolvedValue({ ...base, bio: 'Hello', listing: { ...NONE, seo_title: 'Tea links' } });
    expect(await metadata()).toMatchObject({ description: 'Hello', openGraph: { title: 'Tea links', description: 'Teas', images: LAYOUT.openGraph.images }, twitter: { title: 'Tea links', description: 'Teas' } });
    h.load.mockResolvedValue({ ...base, bio: 'Hello', listing: { ...NONE, image: 'https://cdn.example.com/a.png' } });
    expect(await metadata()).toMatchObject({ title: 'Links', description: 'Hello', openGraph: { title: 'Veda', images: 'https://cdn.example.com/a.png' }, twitter: { images: 'https://cdn.example.com/a.png' } });
  });

  it('a page without a shop gets a full preview of its own and never says robots (backlog 307)', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    h.load.mockResolvedValue(null);
    h.alone.mockResolvedValue({ ...base, standalone: true, listing: { ...NONE, seo_title: 'Tea links', image: `media:${PRODUCT}` } });
    const meta = await metadata({ openGraph: null, twitter: null });
    expect(meta).toMatchObject({ title: { absolute: 'Tea links | Veda' }, openGraph: { type: 'website', siteName: 'Veda', title: 'Tea links' }, twitter: { card: 'summary_large_image' } });
    expect(meta).not.toHaveProperty('robots');
    // Only a picture: the shared link is named after the workspace, not after the app.
    h.alone.mockResolvedValue({ ...base, standalone: true, listing: { ...NONE, image: `media:${PRODUCT}` } });
    expect(await metadata({ openGraph: null, twitter: null })).toMatchObject({ openGraph: { title: 'Veda' } });
  });

  it('shows none of it through a preview link or when no page is open (backlog 307)', async () => {
    const own = { image: `media:${PRODUCT}`, seo_title: 'Tea links', seo_description: 'All our teas' };
    h.preview.mockResolvedValue({ accountId: 'a' });
    h.load.mockResolvedValue({ ...base, listing: own });
    expect(await metadata()).toEqual({ title: 'Links', description: undefined });
    h.preview.mockResolvedValue(null);
    h.load.mockResolvedValue(null);
    expect(await metadata()).toEqual({ title: 'Links', description: undefined });
  });
});
