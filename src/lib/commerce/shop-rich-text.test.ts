import { describe, expect, it } from 'vitest';
import { cutRich, parseRichText, plainOfRich, writeRichText } from './shop-rich-text';

describe('marked text', () => {
  it('reads bold, italic, links and lists, and writes them back the same', () => {
    const text = 'We weave **soft _cotton_** in Pune.\nSee [our story](/pages/about).\n\n- Light\n- Breathable\n\n1. Wash cold\n2. Dry flat';
    expect(writeRichText(parseRichText(text))).toBe(text);
    const [first, list, steps] = parseRichText(text);
    expect(first.lines[0]).toEqual([{ text: 'We weave ' }, { text: 'soft ', bold: true }, { text: 'cotton', bold: true, italic: true }, { text: ' in Pune.' }]);
    expect(first.lines[1][1]).toEqual({ text: 'our story', link: '/pages/about' });
    expect([list.kind, steps.kind]).toEqual(['ul', 'ol']);
    expect(plainOfRich('**Soft** [cotton](/all)')).toBe('Soft cotton');
  });

  it('keeps the numbers of a list that text splits, and puts spaces outside the marks', () => {
    const text = '1. Wash\n\nBy hand.\n\n2. Dry';
    expect(writeRichText(parseRichText(text))).toBe(text);
    expect(writeRichText([{ kind: 'p', lines: [[{ text: 'a' }, { text: ' b ', bold: true }, { text: 'c' }]] }])).toBe('a **b** c');
  });

  it('is cut to its limit without half a mark at the end', () => {
    expect(cutRich('Soft **cotton**', 40)).toBe('Soft **cotton**');
    expect(cutRich('Soft **cotton** saree', 11)).toBe('Soft cott');
    expect(cutRich('Soft **cotton** saree', 14)).toBe('Soft cotton');
    expect(cutRich('See [all sarees](/all) now', 18)).toBe('See');
  });

  it('leaves unclosed marks, snake_case, refused links and HTML as plain words', () => {
    for (const text of ['2 ** 3', '**open', 'a snake_case_name', '[x](javascript:alert)', '<b>hi</b>', '[x](http://a.example)']) {
      expect(parseRichText(text)[0].lines[0].map((p) => p.text).join('')).toBe(text);
      expect(parseRichText(text)[0].lines[0].some((p) => p.link || p.bold || p.italic)).toBe(false);
    }
  });
});
