import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProductGallery, type PhotoShow } from './product-gallery';

const messages = { ShopPublic: { imageN: 'Image {n}', zoom: { open: 'Open photo {n} of {total} large', photo: 'Photo {n} of {total}', previous: 'Previous photo', next: 'Next photo' } } };
const IMAGES = ['a', 'b', 'c'].map((name) => `https://cdn.example.test/${name}.jpg`);
const draw = (show?: PhotoShow, rest: Partial<Parameters<typeof ProductGallery>[0]> = {}) => renderToStaticMarkup(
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
