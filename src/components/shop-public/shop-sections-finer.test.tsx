import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { readSectionCode, sectionCode } from '@/lib/commerce/shop-section-code';
import { contentMediaIds, emptyContent, parseSection, type FieldValues, type SectionStyle } from '@/lib/commerce/shop-sections';
import { EMPTY_THEME, resolveTheme } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const ID = '11111111-1111-4111-8111-111111111111', PICTURE = 'https://a.example/a.png', FILM = 'https://a.example/a.mp4';
const section = (type: string, settings: FieldValues, items: FieldValues[] = [], style?: SectionStyle) => parseSection({ id: 'sec001', type, settings, items, style }, 's');
const draw = (type: string, settings: FieldValues, items: FieldValues[] = [], style?: SectionStyle) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: { close: 'Close' } }}><ShopSectionsView sections={[section(type, settings, items, style)]} ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [{ id: ID, parentId: null, name: 'Cat' }],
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
  const ask = [{ question: 'One', answer: 'A', foldIcon: 'truck' }, { question: 'Two', answer: 'B' }];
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
  });
  it('has its picture served, which stays behind when the section goes to another shop', () => {
    expect(media('blocks', {}, [popup])).toEqual([ID]);
    const shared = sectionCodeOf('blocks', {}, [{ ...popup, text: '[All](/all) [One](https://a.example/x)' }]);
    expect(shared).toContain('[All](/all) One');
    expect(shared).not.toMatch(/1111|a\.example/);
  });
  it('refuses what it does not know', () => expect(() => section('blocks', {}, [{ ...popup, opens: 'tab' }])).toThrow());
});
