import { describe, expect, it } from 'vitest';
import { SHOP_TEMPLATES } from '@/lib/commerce/shop-templates';
import { boxOf, sectionLook } from './design';

const COLORS = { ...SHOP_TEMPLATES.wellness.colors, background: '#ffffff', surface: '#f4f4f4', text: '#111111', primary: '#111111' };
const look = (style: Parameters<typeof sectionLook>[0]) => sectionLook(style, COLORS, { picture: null, full: false, box: false, inside: false });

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
