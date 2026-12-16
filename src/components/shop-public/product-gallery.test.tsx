import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DesignExtrasProvider } from './design-context';
import { ProductGallery, type PhotoShow } from './product-gallery';

const messages = { ShopPublic: { imageN: 'Image {n}', zoom: { open: 'Open photo {n} of {total} large', photo: 'Photo {n} of {total}', previous: 'Previous photo', next: 'Next photo' } } };
const IMAGES = ['a', 'b', 'c'].map((name) => `https://cdn.example.test/${name}.jpg`);
const draw = (show?: PhotoShow, rest: Partial<Parameters<typeof ProductGallery>[0]> = {}) => renderToStaticMarkup(gallery(show, rest));
const gallery = (show?: PhotoShow, rest: Partial<Parameters<typeof ProductGallery>[0]> = {}) => (
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
    <ProductGallery images={IMAGES} name="Saree" index={1} onIndex={() => {}} lead={1} show={show} portrait={false} sizes="100vw" {...rest} />
  </NextIntlClientProvider>);
const count = (html: string, part: string) => html.split(part).length - 1;

describe('the photos of a product, as the server draws them', () => {
  it('are the one that counts alone, as they always were, unless all are shown', () => {
    const usual = '<div class="aspect-square overflow-hidden rounded-[var(--shop-radius)] bg-black/5"><img src="https://cdn.example.test/b.jpg" sizes="100vw" alt="Saree" class="size-full object-cover"/></div>';
    for (const show of [undefined, 'side', 'none'] as const) expect(draw(show)).toContain(usual);
    expect(draw()).not.toContain('a.jpg"');
    expect(draw('grid', { images: [IMAGES[1]], index: 0, lead: 0 })).toContain(usual);
    expect(draw(undefined, { whole: true })).toContain('object-contain');
  });
  it.each(['column', 'grid'] as const)('are all there in a %s, the chosen option\'s first, each opened by its own button', (show) => {
    const html = draw(show, { onZoom: () => {} });
    expect(count(html, '<img')).toBe(3);
    expect(count(html, '@3xl:order-first')).toBe(1);
    for (const n of [1, 2, 3]) expect(html).toContain(`aria-label="Open photo ${n} of 3 large"`);
    for (const name of ['Previous photo', 'Next photo']) expect(html).toContain(`aria-label="${name}"`);
    expect(html).toContain('2 / 3');
  });
});

describe('the shop\'s own photos', () => {
  const look = { phone: 'next', low: true, corners: 12, border: 2 } as const;
  it('show the edge of the next photo on phones, each with its own edge and corners there', () => {
    const html = draw('grid', { look });
    expect(html).toContain('data-peek="true"');
    expect(count(html, 'basis-[88%]')).toBe(3);
    expect(html).toContain('[--shop-radius:var(--shop-photo-corners)]');
    expect(count(html, ' border-[length:var(--shop-photo-border)]')).toBe(3);
    expect(html).toContain('@3xl:max-w-[calc((100dvh-8rem)*2)]');
  });
  it('count in dots on phones, and in a number when there are too many', () => {
    expect(count(draw('column', { look: { phone: 'dots' } }), 'size-1.5')).toBe(3);
    const many = draw('column', { look: { phone: 'dots' }, images: Array.from({ length: 13 }, (_, i) => `https://cdn.example.test/${i}.jpg`) });
    expect(many).toContain('2 / 13');
    expect(many).not.toContain('size-1.5');
  });
  it('have the arrows the shop chose', () => {
    const html = renderToStaticMarkup(<DesignExtrasProvider photos={{ arrow: 'largeArrow', arrowBox: 'none' }}>{gallery('column')}</DesignExtrasProvider>);
    expect(count(html, 'lucide-arrow-left')).toBe(1);
    expect(count(html, 'size-8')).toBe(2);
    expect(html).toContain('size-11');
    expect(draw('column')).toContain('lucide-chevron-left');
  });
});
