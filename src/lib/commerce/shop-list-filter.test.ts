import { describe, expect, it } from 'vitest';
import { allowedPicks, FILTER_CAPS, hasPicks, listHref, optionGroups, picksParams, readPagesShown, readPicks } from './shop-list-filter';

describe('list filters in the address', () => {
  it('keeps an old single ?option= link and reads several values of several options', () => {
    expect(readPicks({ option: 'Size:M' }).options).toEqual(['Size:M']);
    expect(readPicks({ option: ['Size:M', 'Color:Red', 'Size:L', 'Size:M'] }).options).toEqual(['Color:Red', 'Size:L', 'Size:M']);
    expect(optionGroups(['Color:Red', 'Size:L', 'Size:M'])).toEqual([{ name: 'Color', values: ['Red'] }, { name: 'Size', values: ['L', 'M'] }]);
    expect(optionGroups(['Ratio:1:2'])).toEqual([{ name: 'Ratio', values: ['1:2'] }]);
  });
  it('ignores what it does not know and caps what it does', () => {
    const picks = readPicks({ option: ['nocolon', ':x', 'a\u0000:b', `Size:${'x'.repeat(130)}`], brand: ['', 7], stock: 'yes', sale: ['1', '1'], rating: '5', min: '-1', max: '1e9' });
    expect(picks).toEqual({ options: [], brands: [], types: [], tags: [], stock: false, sale: false, rating: null, min: null, max: null });
    expect(hasPicks(picks)).toBe(false);
    expect(readPicks({ tag: Array.from({ length: 40 }, (_, i) => `t${i}`) }).tags).toHaveLength(FILTER_CAPS.tags);
  });
  it('writes one address for one choice, whatever order it came in', () => {
    const a = readPicks({ sale: '1', tag: ['b', 'a'], min: '5', rating: '4', stock: '1' });
    expect(picksParams(a)).toEqual([['min', '5'], ['tag', 'a'], ['tag', 'b'], ['stock', '1'], ['sale', '1'], ['rating', '4']]);
    expect(listHref('/s/demo/all', { sort: 'name', picks: a, more: { after: null } })).toBe('/s/demo/all?sort=name&min=5&tag=a&tag=b&stock=1&sale=1&rating=4');
    expect(listHref('/s/demo/search', { hidden: { q: 'a b' }, more: { more: 2 } })).toBe('/s/demo/search?q=a+b&more=2');
  });
  it('drops what the shop switched off', () => {
    const picks = readPicks({ option: 'Size:M', min: '1', max: '9', brand: 'Acme', stock: '1' });
    expect(picksParams(allowedPicks(picks, ['price', 'option', 'brand']))).toEqual([['stock', '1']]);
  });
  it('bounds how many pages are shown at once', () => {
    expect([undefined, 'x', '0', '3', '99', '100'].map(readPagesShown)).toEqual([1, 1, 1, 3, 10, 1]);
  });
});
