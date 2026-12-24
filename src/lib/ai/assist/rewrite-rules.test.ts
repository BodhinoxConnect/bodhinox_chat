import { describe, expect, it } from 'vitest';
import { aiRewriteEnabled } from './rewrite-flag';
import { parseBrandTone, parsePromptInput, parseStyleText } from './rewrite-rules';

describe('aiRewriteEnabled', () => {
  it('is on only for exactly true', () => {
    expect(aiRewriteEnabled({ AI_REWRITE_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'on', ' true']) expect(aiRewriteEnabled({ AI_REWRITE_ENABLED: value })).toBe(false);
  });
});

describe('Polish texts', () => {
  it('trims, normalises new lines and counts characters, not code units', () => {
    expect(parseStyleText('  a\r\nb ', 5)).toBe('a\nb');
    expect(parseStyleText('😀'.repeat(5), 5)).toBe('😀'.repeat(5));
    expect(parseStyleText('x'.repeat(6), 5)).toBeNull();
  });
  it.each([7, null, '', '   ', 'a\tb', 'a\u0000b', 'Hi {{name}}', 'x}}'])('refuses %j', (value) => {
    expect(parseStyleText(value, 40)).toBeNull();
  });
  it('reads a blank brand tone as none', () => {
    for (const value of [null, '', ' \n ']) expect(parseBrandTone(value)).toEqual({ ok: true, value: null });
    expect(parseBrandTone(' Warm ')).toEqual({ ok: true, value: 'Warm' });
    for (const value of [undefined, 4, 'x'.repeat(301), '{{tone}}']) expect(parseBrandTone(value)).toEqual({ ok: false });
  });
  it('limits the name to one line of 40 characters and the instruction to 300', () => {
    expect(parsePromptInput({ label: ' Remind ', instruction: 'Short\nand kind', extra: 1 })).toEqual({ label: 'Remind', instruction: 'Short\nand kind' });
    for (const body of [null, [], {}, { label: 'x'.repeat(41), instruction: 'a' }, { label: 'a', instruction: 'x'.repeat(301) },
      { label: 'a\nb', instruction: 'a' }, { label: 'a', instruction: '' }]) expect(parsePromptInput(body)).toBeNull();
  });
});
