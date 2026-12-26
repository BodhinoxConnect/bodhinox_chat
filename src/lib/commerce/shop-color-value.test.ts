import { describe, expect, it } from 'vitest';
import { colorParts, colorValue, PALETTE_KEYS, plainColor, resolveColor, solidOn, withOpacity } from './shop-color-value';

const PALETTE = { primary: '#112233', accent: '#ffcc00', background: '#ffffff', surface: '#f4f4f4', text: '#111111' };

describe('a stored color', () => {
  it('is one of three forms, in small letters', () => {
    expect(colorValue('#AABBCC')).toBe('#aabbcc');
    expect(colorValue('#AABBCC80')).toBe('#aabbcc80');
    for (const key of PALETTE_KEYS) {
      expect(colorValue(`@${key}`)).toBe(`@${key}`);
      expect(colorValue(`@${key}80`)).toBe(`@${key}80`);
    }
  });
  it('has no opacity when nothing shows through', () => {
    expect(colorValue('#aabbccff')).toBe('#aabbcc');
    expect(colorValue('@accentFF')).toBe('@accent');
  });
  it.each(['', ' #aabbcc', '#aabbcc\n', '#abc', '#aabbcc8', '#aabbcc800', 'red', '@', '@brand', '@primary8', '@primary800', '@primary 80', '@text;}', '@constructor', 'var(--x)', '#gghhii', null, undefined, 3, {}])(
    'is never %j', (value) => expect(colorValue(value)).toBeNull());
  it('is never a list with one in it', () => expect(colorValue(['#aabbcc'])).toBeNull());
  it('is #rrggbb alone where it has to be plain', () => {
    expect(plainColor('#AABBCC')).toBe('#aabbcc');
    for (const value of ['#aabbcc80', '#aabbccff', '@primary', 'red', '#aabbcc\n', null]) expect(plainColor(value)).toBeNull();
  });
});

describe('drawing it', () => {
  it('follows the palette and keeps its opacity', () => {
    expect(resolveColor('@primary', PALETTE)).toBe('#112233');
    expect(resolveColor('@primary80', PALETTE)).toBe('#11223380');
    expect(resolveColor('@primary80', { ...PALETTE, primary: '#445566' })).toBe('#44556680');
    expect(resolveColor('#aabbcc', PALETTE)).toBe('#aabbcc');
    expect(resolveColor('#aabbcc80', PALETTE)).toBe('#aabbcc80');
  });
  it('lays a see-through color on what is behind it', () => {
    expect(solidOn('#000000', '#ffffff')).toBe('#000000');
    expect(solidOn('#00000080', '#ffffff')).toBe('#7f7f7f');
    expect(solidOn('#00000000', '#ffcc00')).toBe('#ffcc00');
  });
  it('gives every percent back as it was set', () => {
    for (let percent = 0; percent <= 100; percent++) {
      for (const base of ['#aabbcc', '@text']) {
        const value = withOpacity(base, percent);
        expect(colorValue(value)).toBe(value);
        expect(colorParts(value)).toEqual({ base, key: base === '@text' ? 'text' : null, opacity: percent });
      }
    }
  });
});
