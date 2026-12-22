// fix-h: which frame /s/<handle>/links gets. A shop (open or locked) keeps its own layout; without one, only while
// LINK_PAGE_V2_ENABLED is on, a page published by itself gets the plain frame and is never indexed; else the plain 404.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveTheme } from '@/lib/commerce/shop-templates';

const h = vi.hoisted(() => ({ gate: vi.fn(), alone: vi.fn() }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); }, useRouter: () => ({}), usePathname: () => '/' }));
vi.mock('@/components/shop-public/load', () => ({ getShopGate: h.gate, getStandaloneLinkPage: h.alone }));
vi.mock('@/components/shop-public/shop-fonts', () => ({ SHOP_FONT_CLASSES: 'fonts' }));
vi.mock('@/lib/commerce/shop-page-host', () => ({ foreignPageHost: async () => null }));
vi.mock('@/app/s/[handle]/layout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div data-shop-layout>{children}</div>,
  generateMetadata: async () => ({ title: 'shop metadata' }),
}));

import LinkPageLayout, { generateMetadata } from './layout';

const params = Promise.resolve({ handle: 'veda' });
const render = async () => renderToStaticMarkup(await LinkPageLayout({ params, children: <p>links</p> }));

beforeEach(() => {
  vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
  h.gate.mockResolvedValue(null);
  h.alone.mockResolvedValue({ shop: { name: 'Veda', theme: resolveTheme('wellness', {}) } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe('/s/<handle>/links layout', () => {
  it('keeps the shop layout for an open and for a locked shop', async () => {
    for (const state of ['open', 'password', 'coming_soon']) {
      h.gate.mockResolvedValue({ state });
      expect(await render(), state).toBe('<div data-shop-layout="true"><p>links</p></div>');
      expect(await generateMetadata({ params })).toEqual({ title: 'shop metadata' });
    }
    expect(h.alone).not.toHaveBeenCalled();
  });

  it('switch off: 404 without a shop, and the page without a shop is never asked for', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(await generateMetadata({ params })).toEqual({ robots: { index: false, follow: false } });
    expect(h.alone).not.toHaveBeenCalled();
  });

  it('gives a page without a shop the plain frame, never indexed', async () => {
    const html = await render();
    expect(html).toContain('<main class="px-4"><p>links</p></main>');
    expect(html).toContain('--shop-primary');
    expect(html).not.toContain('data-shop-layout');
    expect(html).not.toMatch(/<header|<footer/);
    expect(await generateMetadata({ params })).toEqual({ title: { absolute: 'Veda', template: '%s | Veda' }, robots: { index: false, follow: false } });
  });

  it('is 404 without a shop and without such a page', async () => {
    h.alone.mockResolvedValue(null);
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(await generateMetadata({ params })).toEqual({ robots: { index: false, follow: false } });
  });
});
