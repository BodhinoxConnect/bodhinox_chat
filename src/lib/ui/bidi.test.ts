import { describe, expect, it } from 'vitest';

import { safeName, stripBidi } from './bidi';

const CONTROLS = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c];

describe('direction characters in names', () => {
  it.each(CONTROLS)('removes U+%i', (code) => {
    expect(stripBidi(`A${String.fromCodePoint(code)}B`)).toBe('AB');
  });

  it('cannot reverse the text after a name', () => {
    expect(safeName('Asha\u202Egpj.exe')).toBe('Ashagpj.exe');
  });

  it('keeps Arabic, Hebrew, emoji and joined sequences', () => {
    for (const text of ['محمد أحمد', 'שרה לוי', '👩‍💻 Dev', 'می‌خواهم', 'José']) expect(stripBidi(text)).toBe(text);
  });

  it('gives an empty string for no name', () => {
    expect([safeName(null), safeName(undefined), safeName(' \u200F ')]).toEqual(['', '', '']);
  });
});
