import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { readSectionCode, sectionCode } from '@/lib/commerce/shop-section-code';
import { contentMediaIds, emptyContent, parseSection, type FieldValues, type SectionStyle } from '@/lib/commerce/shop-sections';
import { contrastRatio, EMPTY_THEME, mixHex, resolveTheme } from '@/lib/commerce/shop-templates';
import { inkOver } from './design';
import type { SectionContext } from './section-kit';
import { leadAttributes } from './shop-frame';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/font/local', () => ({ default: () => ({ className: '', variable: '' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const ID = '11111111-1111-4111-8111-111111111111', PICTURE = 'https://a.example/a.png', FILM = 'https://a.example/a.mp4';
const section = (type: string, settings: FieldValues, items: FieldValues[] = [], style?: SectionStyle) => parseSection({ id: 'sec001', type, settings, items, style }, 's');
const draw = (type: string, settings: FieldValues, items: FieldValues[] = [], style?: SectionStyle, products: object[] = []) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: { close: 'Close' } }}><ShopSectionsView sections={[section(type, settings, items, style)]} ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products, categories: [], tree: [{ id: ID, parentId: null, name: 'Cat' }],
  collections: { [ID]: { slug: 'col', title: 'Col', productIds: [ID] } }, whatsappPhone: null, contact: { phone: null, email: null, address: null, hours: null }, image: (ref: string | null) => ref,
  t: ((key: string) => key) as unknown as ShopT, now: 0,
} as unknown as SectionContext} /></NextIntlClientProvider>);
const media = (type: string, settings: FieldValues, items: FieldValues[] = []) => contentMediaIds(EMPTY_THEME, { ...emptyContent(), sections: [section(type, settings, items)] });
const sectionCodeOf = (type: string, settings: FieldValues, items: FieldValues[] = []) => JSON.stringify(readSectionCode(sectionCode('One', section(type, settings, items)))?.section);

describe('the layer over a picture', () => {
  const slide = { image: PICTURE, heading: 'Hi' };
  it('has a color and a way to fade, also where it had nothing to set', () => {
    expect(draw('slideshow', {}, [slide])).toContain('from-black/70');
    for (const html of [draw('slideshow', { shadeColor: '#ffffff' }, [slide]), draw('collage', { shadeColor: '#ffffff' }, [slide]), draw('categories', { shadeColor: '#ffffff', categoryLook: 'tiles' }, [{ image: PICTURE, category: ID }])]) {
      expect(html).not.toContain('from-black/70');
      expect(html).toContain('linear-gradient(to top, color-mix(in srgb, #ffffff 70%, transparent)');
      // White words could not be read on it.
      expect(html).toContain('color:#000000');
    }
    expect(draw('banner', { image: PICTURE, style: 'full', shadeLook: 'above' })).toContain('linear-gradient(to bottom, color-mix(in srgb, #000000 70%, transparent)');
    expect(draw('blocks', { image: PICTURE, shadeLook: 'below' }, [{ kind: 'text', text: 'Hi' }])).toContain('linear-gradient(to top');
    expect(draw('text', { text: 'Hi' }, [], { back: 'picture', backImage: PICTURE, shadeColor: '#112233', backFit: 'whole', backFocus: 'top' })).toMatch(/object-contain!.*object-top.*#112233 40%/);
  });
  it('is not stored while it is the usual one', () =>
    expect(Object.keys(section('slideshow', { overlay: 40, shadeLook: 'auto', gap: 'normal', wordsAt: 'on' }, [slide]).settings)).toEqual([]));
});

describe('words on a layer', () => {
  it('are black only where the layer alone makes them readable on a dark picture', () => {
    expect(inkOver({ shadeColor: '#ff8800' }, 40)).toBe(null);
    expect(inkOver({ shadeColor: '#ffffff10' }, 92)).toBe(null);
    expect(inkOver({ shadeColor: '#00000005' }, 92)).toBe(null);
    expect(inkOver({ shadeColor: '#ffffff' }, 10)).toBe(null);
    for (const [color, even] of [['#ffffff', 50], ['#ff8800', 92], ['#ffffff', 40]] as const) {
      expect(inkOver({ shadeColor: color }, even)).toBe('#000000');
      expect(contrastRatio('#000000', mixHex('#1c1c1c', color, even / 100))).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('keep a layer behind them where it is strong at the other end', () => {
    const html = draw('banner', { image: PICTURE, style: 'full', shadeLook: 'above' });
    expect(html).toContain('#000000 70%, transparent), color-mix(in srgb, #000000 50%, transparent), color-mix(in srgb, #000000 50%, transparent)');
  });
  it('get a stronger layer from a higher number, also in the middle of a slide', () => {
    const at = (overlay: number) => draw('slideshow', { overlay, textPlace: 'middle' }, [{ image: PICTURE, heading: 'Hi' }]);
    expect(at(40)).toContain('bg-black/60');
    expect(at(45)).toContain('#000000 68%');
  });
  it('have a fitting color where a whole picture leaves room', () => {
    expect(draw('blocks', { image: PICTURE, fit: 'whole' }, [{ kind: 'text', text: 'Hi' }])).toContain('style="background:#1c1c1c"');
    expect(draw('blocks', { image: PICTURE, fit: 'whole', shadeColor: '#ffffff', overlay: 80 }, [{ kind: 'text', text: 'Hi' }])).toContain('color:#000000;background:#ededed');
    expect(draw('blocks', {}, [{ kind: 'group', groupId: 'g1', image: PICTURE, fit: 'whole' }, { kind: 'text', text: 'Hi', inGroup: 'g1' }])).toContain('background:#1c1c1c');
  });
  it('give the header its color, and the usual header over slides with words below', () => {
    const theme = resolveTheme('wellness', { design: { header: { over: true } } } as never);
    const lead = (type: string, settings: FieldValues, style: object = {}) => leadAttributes([section(type, settings, type === 'slideshow' ? [{ image: PICTURE }] : [], { width: 'full', ...style })], { theme: { ...theme, design: { header: { over: true } } } as never, image: (ref) => ref, now: 0 });
    expect(lead('slideshow', {})).toMatchObject({ 'data-lead': 'slides', 'data-lead-words': 'light' });
    expect(lead('slideshow', { wordsAt: 'below' })).toBe(undefined);
    expect(lead('slideshow', {}, { roomLeft: 20 })).toBe(undefined);
    expect(lead('slideshow', {}, { roomLeft: 20, back: 'color', backColor: '#112233' })).toMatchObject({ 'data-lead': 'box' });
    expect(lead('banner', { image: PICTURE, style: 'full', align: 'center', shadeColor: '#ffffff' })).toMatchObject({ 'data-lead-words': 'dark' });
  });
});

describe('pictures and slides', () => {
  it('shows a picture behind blocks whole, or a part of it', () => {
    expect(draw('blocks', { image: PICTURE, fit: 'whole', focus: 'left' }, [{ kind: 'text', text: 'Hi' }])).toContain('object-contain object-left');
    expect(draw('blocks', {}, [{ kind: 'group', groupId: 'g1', image: PICTURE, fit: 'whole' }, { kind: 'text', text: 'Hi', inGroup: 'g1' }])).toContain('object-contain');
  });
  it('puts the words of a slide under its picture', () => {
    const html = draw('slideshow', { wordsAt: 'below', gap: 'large' }, [{ image: PICTURE, heading: 'Under it' }]);
    expect(html.indexOf('Under it')).toBeGreaterThan(html.indexOf(PICTURE));
    expect(html).toContain('gap-6!');
    expect(html).not.toContain('text-white');
  });
  it('lets a picture run to the edge, but not out of a panel', () => {
    const edge = { image: PICTURE, toEdge: 'yes', pictureTall: 'large' };
    expect(draw('image_text', edge)).toMatch(/--edge:max.*h-\[420px\]/);
    expect(draw('image_text', edge, [], { scheme: 'card' })).not.toContain('--edge');
  });
});

describe('a video the buyer starts', () => {
  it('has a picture, words and a second start', () => {
    for (const html of [draw('video', { video: FILM, cover: PICTURE, videoWords: 'How we weave', loops: 'yes', videoFit: 'cover' }), draw('blocks', {}, [{ kind: 'video', video: FILM, cover: PICTURE, videoWords: 'How we weave', loops: 'yes', videoFit: 'cover' }])])
      expect(html).toMatch(/poster="https:\/\/a.example\/a.png".*aria-label="How we weave".*loop.*object-cover/);
    expect(draw('video', { video: 'https://youtu.be/dQw4w9WgXcQ', cover: PICTURE })).not.toContain('ytimg');
  });
  it('has its picture served, and leaves it behind when the section goes to another shop', () => {
    expect(media('video', { video: FILM, cover: `media:${ID}` })).toEqual([ID]);
    expect(media('blocks', {}, [{ kind: 'video', video: FILM, cover: `media:${ID}` }])).toEqual([ID]);
    expect(sectionCodeOf('video', { video: FILM, cover: PICTURE })).not.toMatch(/a\.example/);
  });
});

describe('before and after, a lookbook and moving text', () => {
  const both = { before: PICTURE, after: PICTURE };
  it('has the owner\'s words on the pictures, or none, and a line of a color that can be seen', () => {
    const html = draw('before_after', { ...both, beforeWords: 'Raw silk', afterWords: 'Saree', labelsAt: 'top', barColor: '#112233', slideWay: 'updown' });
    for (const part of ['>Raw silk<', '>Saree<', 'absolute top-3', 'background:#112233;color:#ffffff', 'aria-orientation="vertical"', 'inset(0 0 50% 0)']) expect(html).toContain(part);
    expect(html).toContain('max-w-[85%]');
    expect(draw('before_after', { ...both, beforeWords: 'Raw silk' })).toContain('max-w-[45%]');
    expect(draw('before_after', both)).not.toContain('max-w-[45%]');
    const bare = draw('before_after', { ...both, labelsAt: 'none' });
    expect(bare).not.toContain('>compare.before<');
    expect(bare).toContain('aria-valuetext="compare.before 50%');
  });
  it('turns the moving text around', () => {
    expect(draw('marquee', { way: 'right' }, [{ text: 'Hi' }])).toContain('animation-direction:reverse');
    expect(draw('marquee', {}, [{ text: 'Hi' }])).not.toContain('animation-direction');
  });
});

describe('questions, icons and lines', () => {
  const ask: FieldValues[] = [{ question: 'One', answer: 'A', foldIcon: 'truck' }, { question: 'Two', answer: 'B' }];
  it('opens the first question and has another sign and an icon', () => {
    const html = draw('faq', { firstOpen: 'yes', foldSign: 'arrow' }, ask);
    expect(html.match(/<details[^>]* open/g)).toHaveLength(1);
    expect(html).toContain('lucide-truck');
    expect(html).not.toContain('>+<');
    expect(draw('blocks', {}, [{ kind: 'fold', question: 'One', answer: 'A', foldSign: 'arrow', foldIcon: 'leaf' }])).toMatch(/lucide-leaf.*group-open:rotate-180/);
  });
  it('takes a picture of the shop as an icon', () => {
    expect(draw('blocks', {}, [{ kind: 'icon', text: 'Hand made', image: PICTURE }])).toMatch(/<img[^>]*a\.png.*Hand made/);
    expect(draw('trust_badges', {}, [{ text: 'Hand made', image: PICTURE }])).toContain(PICTURE);
    expect(media('trust_badges', {}, [{ text: 'Hand made', image: `media:${ID}` }])).toEqual([ID]);
  });
  it('rounds the ends of a line that is thick enough, and evens out headings', () => {
    const round = (thick: number) => draw('blocks', {}, [{ kind: 'line', thick, ends: 'round' }]);
    expect(round(6)).toContain('rounded-full');
    expect(round(1)).not.toContain('rounded-full');
    expect(draw('blocks', {}, [{ kind: 'heading', text: 'Hi', breaks: 'balance' }])).toContain('text-wrap:balance');
    expect(draw('text', { heading: 'Hi' }, [], { breaks: 'balance' })).toContain('text-balance');
  });
});

describe('a popup', () => {
  const popup = { kind: 'popup', buttonLabel: 'How to wash', heading: 'Care', text: 'Wash **cold**.', image: `media:${ID}` };
  it('is a button that opens a dialog, and nothing while nothing is in it', () => {
    expect(draw('blocks', {}, [popup])).toMatch(/<button type="button" aria-haspopup="dialog"[^>]*><span[^>]*>How to wash<\/span><\/button><dialog/);
    expect(draw('blocks', {}, [{ kind: 'popup', buttonLabel: 'How to wash' }])).not.toContain('<button');
    // Its words are in the page while it is closed.
    expect(draw('blocks', {}, [popup])).toMatch(/<dialog(?![^>]* open)[^>]*>.*<strong[^>]*>cold/);
  });
  it('has its picture served, which stays behind when the section goes to another shop', () => {
    expect(media('blocks', {}, [popup])).toEqual([ID]);
    const shared = sectionCodeOf('blocks', {}, [{ ...popup, text: '[All](/all) [One](https://a.example/x)' }]);
    expect(shared).toContain('[All](/all) One');
    expect(shared).not.toMatch(/1111|a\.example/);
  });
  it('refuses what it does not know', () => expect(() => section('blocks', {}, [{ ...popup, opens: 'tab' }])).toThrow());
});

describe('room, sizes and cards', () => {
  const cat = { category: ID, image: PICTURE }, col = { collection: ID, image: PICTURE };
  it('has room at single sides of a section and of a block', () => {
    expect(draw('text', { text: 'Hi' }, [], { roomLeft: 40 })).toContain('--room-left:40px;--room-right:0px');
    const html = draw('blocks', {}, [{ kind: 'text', text: 'Hi', pad: 10, moreLeft: 30 }]);
    expect(html).toContain('--in-top:0px;--in-right:0px;--in-bottom:0px;--in-left:30px');
    expect(html).not.toContain('--room:0px');
    expect(draw('blocks', {}, [{ kind: 'pay', points: 'UPI\nCards', moreTop: 20 }]).match(/--in-top:20px/g)).toHaveLength(1);
    expect(section('text', {}, [], { roomLeft: 0 })).not.toHaveProperty('style');
  });
  it('sets the cards apart, and makes them a slider on phones alone', () => {
    expect(draw('categories', { categoryLook: 'tiles', cardGap: 'large', rowGap: 'none' }, [cat])).toContain('--card-across:2.5rem;--card-down:0px');
    expect(draw('testimonials', { view: 'phoneSlider' }, [{ quote: 'Good' }])).toMatch(/class="[^"]*phoneSlider[^"]*words/);
    expect(draw('gallery', { view: 'slider', arrowsAt: 'above' }, [{ image: PICTURE }])).toContain('untitled');
    expect(draw('gallery', { view: 'slider' }, [{ image: PICTURE }])).not.toContain('arrowsAbove');
  });
  it('shows up to sixteen collections, with the name on the picture', () => {
    expect(section('collection_list', {}, Array.from({ length: 16 }, () => col)).items).toHaveLength(16);
    expect(() => section('collection_list', {}, Array.from({ length: 17 }, () => col))).toThrow();
    expect(draw('collection_list', { nameAt: 'on' }, [col])).toMatch(/text-white.*from-black\/70.*Col/);
    // Without a position the picture would lie over its layer.
    expect(draw('collection_list', { nameAt: 'on' }, [col])).toMatch(/<img[^>]*class="(?=[^"]*-z-10)[^"]*\brelative\b/);
    expect(draw('collection_list', { nameAt: 'on', shadeColor: '#ffffff' }, [col])).toContain('color:#000000');
  });
  it('has button widths, space on phones and text on one level', () => {
    const button = (look: FieldValues) => draw('blocks', {}, [{ kind: 'button', buttonLabel: 'Go', ...look }]);
    expect(button({ buttonWide: 'half', buttonPhone: 'full' })).toMatch(/w-1\/2.*@max-3xl:block @max-3xl:w-full/);
    expect(button({})).not.toContain('@max-3xl:w');
    expect(draw('blocks', {}, [{ kind: 'line', look: 'space', tall: 400, phoneTall: 20 }])).toContain('--phone-tall:20px;--tall:400px');
    expect(draw('blocks', { split: 'two', valign: 'baseline' }, [{ kind: 'text', text: 'Hi' }, { kind: 'text', text: 'Hi', col: 2 }])).toContain('@3xl:items-baseline');
  });
});

describe('a banner or slide that is one link', () => {
  const links = (html: string) => html.match(/<a /g)?.length ?? 0;
  const words = { heading: 'Diwali sale', buttonLabel: 'Look', buttonLink: '/collections/sale', button2Label: 'More' };
  it('has one link over it with a name, and no link in it', () => {
    for (const style of ['full', 'split', 'band']) {
      const html = draw('banner', { ...words, style, image: PICTURE, press: 'all' });
      expect(links(html)).toBe(1);
      expect(html).toMatch(/<section class="relative .*<a [^>]*class="absolute inset-0 [^>]*href="[^"]*\/collections\/sale"[^>]*><span class="sr-only">Diwali sale<\/span><\/a>/);
      expect(html).not.toContain('>More<');
    }
    const slides = draw('slideshow', { press: 'all' }, [{ ...words, image: PICTURE }, { image: PICTURE, alt: 'Poster' }]);
    expect(links(slides)).toBe(2);
    expect(slides).toContain('<span class="sr-only">Poster</span>');
    // The layer is for words: a picture alone has none.
    expect(slides.match(/from-black\/70/g)).toHaveLength(1);
  });
  it('can be a picture alone, whole and with its description as the name of the link', () => {
    const html = draw('banner', { ...words, image: PICTURE, alt: 'Poster', press: 'picture' });
    expect(links(html)).toBe(1);
    expect(html).toMatch(/<a [^>]*href="[^"]*\/collections\/sale"[^>]*><img[^>]*alt="Poster"[^>]*class="block h-auto w-full"/);
    expect(html).not.toContain('Diwali sale');
    // Without a picture it is the usual banner.
    expect(draw('banner', { ...words, press: 'picture' })).toContain('Diwali sale');
  });
});

describe('few products and titles', () => {
  const SAREE = { id: ID, name: 'Saree', slug: 'saree', description: null, categoryId: null, images: [PICTURE, 'https://a.example/b.png'], variants: [{ id: ID, name: 'One', priceMinor: 100000, compareAtMinor: null, inStock: true, available: 3, options: {} }] };
  it('puts one product in a row on phones', () => {
    expect(draw('product_grid', { onPhones: 'one' }, [], undefined, [SAREE])).toContain('grid-cols-1 @lg:grid-cols-2');
    expect(draw('product_grid', {}, [], undefined, [SAREE])).not.toContain('@lg:grid-cols-2');
  });
  it('is a row to swipe on phones alone, with each product once', () => {
    const html = draw('product_grid', { view: 'phoneSlider', onPhones: 'one' }, [], undefined, [SAREE]);
    expect(html).toContain('@max-3xl/shop:[&amp;&gt;div]:flex');
    expect(html).not.toContain('@lg:grid-cols-2');
    expect(html.match(/data-product-card/g)).toHaveLength(1);
    expect(draw('product_grid', {}, [], undefined, [SAREE])).not.toContain('/shop:[');
  });
  it('draws an old featured collection with nothing chosen as before: its title, and only products the page has for other sections', () => {
    const old = { title: null, collection: null, category: null, limit: 4 };
    const alone = draw('featured_collection', old);
    expect(alone).toContain('noProducts');
    expect(alone).not.toContain('data-product-card');
    expect(draw('featured_collection', old, [], undefined, [SAREE]).match(/data-product-card/g)).toHaveLength(1);
  });
  it('has one photo of a featured product, or all of them', () => {
    const one = draw('featured_product', { product: ID }, [], undefined, [SAREE]), all = draw('featured_product', { product: ID, photos: 'all' }, [], undefined, [SAREE]);
    expect(one).not.toContain('data-preview-control');
    expect(all).toContain('data-preview-control');
    // A single photo has nothing to swipe to.
    expect(draw('featured_product', { product: ID, photos: 'all' }, [], undefined, [{ ...SAREE, images: [PICTURE] }])).not.toContain('data-preview-control');
  });
  it('puts the title in the middle', () => {
    expect(draw('product_grid', {}, [], { titles: 'center' })).toContain('centered');
    expect(section('product_grid', {}, [], { titles: 'left' })).not.toHaveProperty('style');
  });
});
