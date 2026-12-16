// v1.2-w6: what an admin may save, how a damaged stored object reads, and what a visitor gets.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  contrastRatio, DEFAULT_APPEARANCE, mediaIdsOf, onColor, parseAppearance, parseAppearanceInput, pickLocale, publicAppearance,
  type WidgetAppearance,
} from './appearance';

const IMAGE = '99999999-9999-4999-8999-99999999999a';
const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const input = (over: Record<string, unknown> = {}) => parseAppearanceInput({ ...DEFAULT_APPEARANCE, ...over });

describe('parseAppearanceInput', () => {
  it('accepts a valid object, lower-cases colours and ids, trims texts and drops empty ones', () => {
    expect(input()).toEqual(DEFAULT_APPEARANCE);
    expect(input({ color: '#0071E3', avatar: IMAGE.toUpperCase(), texts: { ko: { title: '  안녕 ', greeting: 'a\r\nb', away: ' ' }, en: { title: '' } } }))
      .toEqual({ ...DEFAULT_APPEARANCE, color: '#0071e3', avatar: IMAGE, texts: { ko: { title: '안녕', greeting: 'a\nb' } } });
  });

  it.each([
    ['short colour', { color: '#fff' }], ['colour name', { color: 'red' }], ['rgb()', { color: 'rgb(0,0,0)' }], ['bad hex', { color: '#gggggg' }],
    ['trailing text', { color: '#000000;x' }], ['trailing newline', { color: '#000000\n' }], ['css', { css: 'a{}' }], ['custom_css', { custom_css: '' }],
    ['font', { font: 'x' }], ['url', { url: 'https://x' }],
    ['icon', { launcher_icon: 'star' }], ['image id', { launcher_image: 'https://x/y.png' }], ['avatar id', { avatar: '1' }],
    ['bubble', { bubble: 'oval' }], ['dark mode', { dark_mode: true }], ['language', { language: 'fr' }], ['switch', { greeting: 'true' }],
    ['branding', { hide_branding: 1 }], ['locale key', { texts: { fr: { title: 'x' } } }], ['text key', { texts: { en: { footer: 'x' } } }],
    ['long title', { texts: { en: { title: 'a'.repeat(41) } } }], ['long greeting', { texts: { en: { greeting: 'a'.repeat(301) } } }],
    ['NUL', { texts: { en: { away: 'a\u0000b' } } }], ['escape', { texts: { en: { greeting: 'a\u001bb' } } }],
    ['newline in title', { texts: { en: { title: 'a\nb' } } }], ['lone surrogate', { texts: { en: { away: 'a\ud800' } } }],
    ['missing key', { color: undefined }], ['text not a string', { texts: { en: { title: 5 } } }], ['texts array', { texts: [] }],
  ])('refuses %s', (_label, over) => expect(input(over)).toBeNull());

  it.each([null, 'x', [], 5])('refuses the non-object %j', (body) => expect(parseAppearanceInput(body)).toBeNull());
});

describe('parseAppearance', () => {
  it('reads {} and anything else that is not an object as the defaults', () => {
    for (const raw of [{}, null, [], 'x']) expect(parseAppearance(raw)).toEqual(DEFAULT_APPEARANCE);
  });

  it('falls back field by field', () => {
    expect(parseAppearance({ color: 'red', bubble: 'soft', avatar: IMAGE, greeting: 'yes', css: 'x',
      texts: { en: { title: 'Hi', away: 5, extra: 'x' }, fr: { title: 'x' }, es: 'x' } }))
      .toEqual({ ...DEFAULT_APPEARANCE, bubble: 'soft', avatar: IMAGE, texts: { en: { title: 'Hi' } } });
  });

  it('is stable, so an unchanged save compares equal', () => {
    const saved = input({ texts: { pt: { away: 'x', title: 'y' }, en: { title: 'z' } } })!;
    const reordered = Object.fromEntries(Object.entries(saved).reverse());
    expect(JSON.stringify(parseAppearance(reordered))).toBe(JSON.stringify(saved));
  });
});

describe('colours', () => {
  it('measures contrast and always finds readable text', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBe(1);
    const steps = Array.from({ length: 16 }, (_, i) => (i * 17).toString(16).padStart(2, '0'));
    let worst = 21;
    for (const r of steps) for (const g of steps) for (const b of steps) {
      const color = `#${r}${g}${b}`;
      worst = Math.min(worst, contrastRatio(color, onColor(color)));
    }
    expect(worst).toBeGreaterThanOrEqual(4.5);
  });
});

describe('pickLocale', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['es', 'ko', 'ko'], ['pt-BR,pt;q=0.9', 'auto', 'pt'], ['fr,es;q=0.5,ko;q=0.8', 'auto', 'ko'], ['ES-mx', 'auto', 'es'],
    ['fr-FR', 'auto', 'en'], [null, 'auto', 'en'], ['', 'auto', 'en'], ['*', 'auto', 'en'], ['es;q=0', 'auto', 'en'], ['es;q=abc,ko', 'auto', 'ko'],
    [`${'x,'.repeat(5000)}es`, 'auto', 'en'], [';;;,,,=', 'auto', 'en'], ['constructor', 'auto', 'en'],
  ] as const)('%s with %s gives %s', (header, fixed, expected) => {
    expect(pickLocale(header, fixed)).toBe(expected);
  });

  it('falls back to the deployment language', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'es');
    expect(pickLocale('fr', 'auto')).toBe('es');
  });
});

describe('publicAppearance', () => {
  const view = (over: Partial<WidgetAppearance>, unbranded = false, locale: 'en' | 'es' = 'en') =>
    publicAppearance({ ...DEFAULT_APPEARANCE, ...over }, { key: KEY, unbranded, locale });

  it('is branded unless the owner hides the line and the plan allows it', () => {
    expect([view({}).branded, view({}, true).branded, view({ hide_branding: true }).branded, view({ hide_branding: true }, true).branded])
      .toEqual([true, true, true, false]);
  });

  it('gives one language and asset paths only', () => {
    const look = view({ color: '#ffcc00', avatar: IMAGE, launcher_image: IMAGE, greeting: true, texts: { en: { title: 'Hi' }, es: { title: 'Hola' } } }, false, 'es');
    expect(look).toEqual({ locale: 'es', color: '#ffcc00', onColor: '#000000', bubble: 'round', darkMode: 'light',
      avatarUrl: `/api/public/webchat/${KEY}/asset/${IMAGE}`, launcher: { icon: 'chat', image: `/api/public/webchat/${KEY}/asset/${IMAGE}` },
      greeting: { on: true, text: null }, title: 'Hola', away: null, branded: true });
  });

  it('names each picture once', () => {
    expect(mediaIdsOf({ ...DEFAULT_APPEARANCE, avatar: IMAGE, launcher_image: IMAGE })).toEqual([IMAGE]);
    expect(mediaIdsOf(DEFAULT_APPEARANCE)).toEqual([]);
  });
});

it('stays on the four core languages while the app offers Hindi (v1.1-m)', () => {
  process.env.APP_EXTRA_LOCALES = 'hi';
  try {
    expect(pickLocale('hi-IN,hi;q=0.9,es;q=0.5', 'auto')).toBe('es');
    expect(pickLocale('hi', 'auto')).toBe('en');
  } finally {
    delete process.env.APP_EXTRA_LOCALES;
  }
});
