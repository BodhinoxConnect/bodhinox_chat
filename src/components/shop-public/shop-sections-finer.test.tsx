import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { readSectionCode, sectionCode } from '@/lib/commerce/shop-section-code';
import { contentMediaIds, emptyContent, parseSection, type FieldValues, type SectionStyle } from '@/lib/commerce/shop-sections';
import { EMPTY_THEME, resolveTheme } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const ID = '11111111-1111-4111-8111-111111111111', PICTURE = 'https://a.example/a.png', FILM = 'https://a.example/a.mp4';
const section = (type: string, settings: FieldValues, items: FieldValues[] = [], style?: SectionStyle) => parseSection({ id: 'sec001', type, settings, items, style }, 's');
const draw = (type: string, settings: FieldValues, items: FieldValues[] = [], style?: SectionStyle) => renderToStaticMarkup(<ShopSectionsView sections={[section(type, settings, items, style)]} ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [{ id: ID, parentId: null, name: 'Cat' }],
  collections: { [ID]: { slug: 'col', title: 'Col', productIds: [ID] } }, whatsappPhone: null, contact: { phone: null, email: null, address: null, hours: null }, image: (ref: string | null) => ref,
  t: ((key: string) => key) as unknown as ShopT, now: 0,
} as unknown as SectionContext} />);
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
