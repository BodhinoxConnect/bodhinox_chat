import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import en from '../../../messages/en.json';
import { ProductBuy } from './product-buy';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/' }));

const product = (inStock = true) => ({ id: 'p1', slug: 'balm', name: 'Balm', description: null, disclosure: null, category: null, images: [], tags: [], details: [], options: [],
  variants: [{ id: 'v1', options: {}, priceMinor: 8000, compareAtMinor: null, inStock, imageIndex: null, available: inStock ? 4 : 0, shipsBy: null }] }) as unknown as PublicProduct;
const draw = (texts?: { highlights: string[]; buyButton: string | null }, inStock = true) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}>
    <ProductBuy handle="demo" product={product(inStock)} currency="INR" canNotify={false} layout={{} as never} texts={texts} />
  </NextIntlClientProvider>);

describe('the seller\'s own texts on a product page (backlog 304)', () => {
  it('leaves the page as it was without them', () => {
    expect(draw()).toContain('Add to cart');
    expect(draw({ highlights: [], buyButton: null })).toBe(draw());
  });
  it('shows the lines as text, never as HTML, and the words on the button instead of Add to cart', () => {
    const html = draw({ highlights: ['Made by hand', '<b>Vegan</b>'], buyButton: 'Get yours' });
    expect(html).toContain('<li>Made by hand</li><li>&lt;b&gt;Vegan&lt;/b&gt;</li>');
    expect(html).toContain('Get yours');
    expect(html).not.toContain('Add to cart');
  });
  it('still says Sold out', () => {
    const html = draw({ highlights: [], buyButton: 'Get yours' }, false);
    expect(html).toContain('Sold out');
  });
});
