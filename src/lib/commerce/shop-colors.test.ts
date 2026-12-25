import { describe, expect, it } from 'vitest';
import { isColorOption, swatchOf } from './shop-colors';

const color = (value: string, items: Parameters<typeof swatchOf>[1] = []) => swatchOf(value, items)?.color ?? null;
const luma = (hex: string) => [1, 3, 5].reduce((sum, at) => sum + parseInt(hex.slice(at, at + 2), 16), 0);

describe('color options', () => {
  it('knows the option that chooses a color, in any of the shop languages', () => {
    for (const name of ['Color', 'COLOUR', ' colors ', 'Shade', 'Cor', 'Tono', 'Cólor', '색상', '색깔', '컬러', 'रंग', 'రంగు', 'நிறம்']) expect(isColorOption(name), name).toBe(true);
    for (const name of ['Size', '', 'Colorful', 'रग', 'constructor', '__proto__']) expect(isColorOption(name), name).toBe(false);
  });

  it('takes the name the shop gives it as well', () => {
    expect(isColorOption('Saree body', 'saree BODY ')).toBe(true);
    expect(isColorOption('Color', 'Saree body')).toBe(true);
    expect(isColorOption('Size', 'Saree body')).toBe(false);
    expect(isColorOption('Size', null)).toBe(false);
    expect(isColorOption('', '')).toBe(false);
  });
});

describe('the color behind a name', () => {
  it('knows common names, however they are written', () => {
    expect(color('Maroon')).toBe('#800000');
    expect(color('  bottle   GREEN ')).toBe('#006a4e');
    expect(color('off-white')).toBe(color('Off White'));
    expect(color('Marrón')).toBe(color('brown'));
    expect(color('azul marinho')).toBe(color('navy blue'));
    expect(color('빨강')).toBe(color('Red'));
    for (const name of ['Mustard', 'Teal', 'Peacock', 'Rust', 'Wine', 'Cream', 'Beige', 'Rani pink', 'Sky blue', 'Royal blue', 'Rose gold', 'Gold', 'Silver', 'Copper', 'Olive',
      'Mehendi', 'Magenta', 'Lavender', 'Mauve', 'Peach', 'Coral', 'Turmeric', 'Charcoal']) expect(color(name), name).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('makes a known color lighter or darker', () => {
    const blue = luma(color('blue')!);
    expect(luma(color('Light blue')!)).toBeGreaterThan(blue);
    expect(luma(color('Pale blue')!)).toBeGreaterThan(luma(color('Light blue')!));
    expect(luma(color('Dark blue')!)).toBeLessThan(luma(color('Deep blue')!));
    expect(luma(color('Deep blue')!)).toBeLessThan(blue);
    expect(color('azul claro')).toBe(color('light blue'));
    expect(color('Dark black')).toBe('#000000');
    expect(color('Light white')).toBe('#ffffff');
    expect(color('Dark')).toBeNull();
  });

  it('falls back to the last word of a longer name', () => {
    expect(color('Tulip red')).toBe(color('red'));
    expect(color('Light tulip red')).toBe(color('light red'));
    expect(color('Red checks')).toBeNull();
  });

  it('reads two colors, and no more than it can show', () => {
    const both = { color: '#000000', color2: '#ffffff' };
    for (const value of ['Black / White', 'Black/White', 'black & white', 'Black + White', 'Black and white', 'Black, White', 'Negro y blanco', 'Preto e branco']) expect(swatchOf(value, []), value).toEqual(both);
    expect(swatchOf('Light blue and navy', [])).toEqual({ color: color('light blue'), color2: color('navy') });
    expect(swatchOf('Red, white, blue', [])).toBeNull();
    expect(swatchOf('Zari / Red', [])).toBeNull();
  });

  it("puts the shop's own colors first", () => {
    const items = [{ name: null, color: null }, { name: 'Maroon', color: null }, { name: ' maroon ', color: '#6A0F1F' }, { name: 'Zari', color: '#c9a227' }, { name: 'Black & white', color: '#777777' }];
    expect(swatchOf('MAROON', items)).toEqual({ color: '#6a0f1f' });
    expect(swatchOf('Zari / Maroon', items)).toEqual({ color: '#c9a227', color2: '#6a0f1f' });
    expect(swatchOf('Black & White', items)).toEqual({ color: '#777777' });
    expect(color('Red', items)).toBe(color('Red'));
  });

  it('keeps apart names that share their last word', () => {
    expect(color('White gold')).not.toBe(color('Yellow gold'));
    expect(swatchOf('Red with gold', [])).toEqual({ color: color('Red'), color2: color('Gold') });
    expect(color('Red with gold border')).toBeNull();
    expect(color('연한 파랑')).not.toBe(color('진한 파랑'));
  });

  it('takes a color code as it is', () => {
    expect(swatchOf('#AABBCC', [])).toEqual({ color: '#aabbcc' });
    for (const value of ['#abc', 'aabbcc', '#aabbcc;', '#aabbccdd']) expect(color(value), value).toBeNull();
  });

  it('never gives back anything but a plain color', () => {
    const hostile = ['url(https://evil.example/x)', '__proto__', 'constructor', 'toString', 'red;background:url(x)', 'expression(alert(1))', 'var(--x)', '</style><script>', '', ' ', '/', 'red"', 'javascript: red'];
    for (const value of hostile) {
      const swatch = swatchOf(value, [{ name: value, color: 'red;background:url(x)' }, { name: 'x', color: '#zzzzzz' }]);
      for (const one of Object.values(swatch ?? {})) expect(one, value).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(swatchOf('url(https://evil.example/x)', [])).toBeNull();
    expect(swatchOf('__proto__', [])).toBeNull();
    expect(swatchOf('constructor', [])).toBeNull();
    expect(swatchOf('red;background:url(x)', [])).toBeNull();
  });
});
