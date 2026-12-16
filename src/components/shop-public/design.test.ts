import { describe, expect, it } from 'vitest';
import type { FieldValues } from '@/lib/commerce/shop-sections';
import { SHOP_TEMPLATES } from '@/lib/commerce/shop-templates';
import { boxOf, lettersOf, phoneShareOf, placeOf, sectionLook, widthOf } from './design';

const COLORS = { ...SHOP_TEMPLATES.wellness.colors, background: '#ffffff', surface: '#f4f4f4', text: '#111111', primary: '#111111' };
const look = (style: Parameters<typeof sectionLook>[0]) => sectionLook(style, COLORS, { picture: null, full: false, box: false, inside: false });

describe('own values on phones', () => {
  it('draw nothing while they are not set', () => {
    const unset: FieldValues[] = [{}, { phoneWidth: 0, phoneAbove: -1, phonePad: -1, phoneCorners: 'same', phoneTextSize: 'same' }];
    for (const item of unset) {
      expect([boxOf(item), widthOf(item), lettersOf(item), phoneShareOf(item)]).toEqual([undefined, undefined, undefined, undefined]);
      expect(placeOf(item)).toEqual({ className: '', attributes: {} });
    }
    expect(widthOf({ width: 50 })).toEqual({ className: '', style: { width: '50%', maxWidth: '100%' } });
  });
  it('only count below the width of a phone, and leave the computer its own', () => {
    const looks = [boxOf({ pad: 20, corners: 'large', phonePad: 0, phoneCorners: 'none' }), widthOf({ width: 50, phoneWidth: 100 }), lettersOf({ phoneTextSize: 'small' })];
    expect(looks[0]?.style).toMatchObject({ '--pad': '20px', borderRadius: '28px', '--phone-room': '0px', '--phone-corners': '0px' });
    expect(looks[1]?.style).toMatchObject({ width: '50%', '--phone-width': '100%' });
    expect(looks[2]?.style).toEqual({ '--phone-text': '0.875rem' });
    for (const look of [looks[1], looks[2]]) expect(look!.className.split(' ').every((name) => name.startsWith('@max-3xl:') && name.endsWith('!'))).toBe(true);
    expect(placeOf({ above: 40, phoneAbove: 0 }).attributes.style).toEqual({ '--above': '40px', '--phone-above': '0px' });
    expect(phoneShareOf({ phoneWidth: 50 })?.style).toEqual({ '--share-low': 'calc(50% - 0.5 * var(--between-low))' });
  });
  it('take the corners a button, a label or a card usually has', () => {
    const corners = (kind: string) => boxOf({ kind, corners: 'none', phoneCorners: 'theme' })?.style?.['--phone-corners'];
    expect([corners('button'), corners('label'), corners('text')]).toEqual(['var(--shop-button-radius)', 'var(--shop-button-radius)', 'var(--shop-radius)']);
  });
});

describe('see-through colors', () => {
  it('of a block get words that read on what is behind it', () => {
    expect(boxOf({ fill: '#ffffff22' }, COLORS, '#1c1c1c')?.style).toMatchObject({ background: '#ffffff22', color: '#ffffff' });
    expect(boxOf({ fill: '#ffffff22' }, COLORS)?.style).toMatchObject({ background: '#ffffff22', color: '#000000' });
    expect(boxOf({ fill: '#00000022' }, undefined, '#ffffff')?.style).toMatchObject({ background: '#00000022', color: '#000000' });
  });
  it('of a section are mixed with the page, and told to what is in it', () => {
    const { style, on } = look({ back: 'color', backColor: '#00000080' });
    expect(style).toMatchObject({ '--shop-bg': '#7f7f7f' });
    expect(on.background).toBe('#7f7f7f');
    expect(String(look({ back: 'blend', backColor: '#000000', backColor2: '#00000000' }).style?.background)).toContain('#000000, #ffffff');
  });
  it('leave a section without them on the page', () => expect(look(undefined).on.background).toBe('#ffffff'));
});
