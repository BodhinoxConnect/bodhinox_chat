import { describe, expect, it } from 'vitest';
import { parseReviewReply } from '../review-data';
import { parseBulkEdit } from './bulk-edit';
import { bulkCompare, bulkPrice } from './bulk-price-rules';
import { parseListingImage, parseOrder } from './listing-art';
import { parseRelatedIds } from './products';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const MAX = 1_000_000_000;

describe('bulk price rules', () => {
  it('sets, raises and lowers, in minor units', () => {
    expect(bulkPrice(null, { mode: 'set', value: 500, round: 'none' }, 2, MAX)).toBe(500);
    expect(bulkPrice(10_000, { mode: 'percent', value: 1000, round: 'none' }, 2, MAX)).toBe(11_000);
    expect(bulkPrice(10_000, { mode: 'percent', value: -2500, round: 'none' }, 2, MAX)).toBe(7500);
    expect(bulkPrice(10_000, { mode: 'amount', value: -100, round: 'none' }, 2, MAX)).toBe(9900);
  });
  it('rounds to whole units, or up to an ending in nine', () => {
    expect(bulkPrice(null, { mode: 'set', value: 12_349, round: 'whole' }, 2, MAX)).toBe(12_300);
    expect(bulkPrice(null, { mode: 'set', value: 12_000, round: 'nine' }, 2, MAX)).toBe(12_900);
    expect(bulkPrice(null, { mode: 'set', value: 12_900, round: 'nine' }, 2, MAX)).toBe(12_900);
  });
  it('never turns a cut into a rise by rounding, or a rise into a cut', () => {
    expect(bulkPrice(9500, { mode: 'percent', value: -200, round: 'nine' }, 2, MAX)).toBe(8900);
    expect(bulkPrice(49_900, { mode: 'percent', value: -100, round: 'nine' }, 2, MAX)).toBe(48_900);
    expect(bulkPrice(1000, { mode: 'percent', value: -500, round: 'nine' }, 2, MAX)).toBe(900);
    expect(bulkPrice(500, { mode: 'percent', value: -500, round: 'nine' }, 2, MAX)).toBeNull();
    expect(bulkPrice(9960, { mode: 'amount', value: -5, round: 'whole' }, 2, MAX)).toBeNull();
    expect(bulkPrice(10_040, { mode: 'amount', value: 5, round: 'whole' }, 2, MAX)).toBeNull();
  });
  it('leaves alone what it cannot work out', () => {
    expect(bulkPrice(null, { mode: 'percent', value: 500, round: 'none' }, 2, MAX)).toBeNull();
    expect(bulkPrice(100, { mode: 'amount', value: -100, round: 'none' }, 2, MAX)).toBeNull();
    expect(bulkPrice(MAX, { mode: 'amount', value: 1, round: 'none' }, 2, MAX)).toBeNull();
  });
  it('keeps, gives or copies the compare-at price', () => {
    expect(bulkCompare(100, 200, null)).toBe(200);
    expect(bulkCompare(100, 200, { mode: 'old' })).toBe(100);
    expect(bulkCompare(100, 200, { mode: 'set', value: null })).toBeNull();
  });
});

describe('fixed input shapes', () => {
  it('takes only a known bulk change with something in it', () => {
    expect(parseBulkEdit({ ids: [id(1), id(1)], tags_add: ['Sale'] })).toMatchObject({ ids: [id(1)], preview: false, change: { tagsAdd: ['sale'] } });
    for (const bad of [{ ids: [], tags_add: ['a'] }, { ids: [id(1)] }, { ids: ['x'], tags_add: ['a'] }, { ids: [id(1)], price: { mode: 'free', value: 1 } },
      { ids: [id(1)], price: { mode: 'set', value: 0 } }, { ids: [id(1)], price: { mode: 'percent', value: -10_000 } }, { ids: [id(1)], compare_at: { mode: 'x' } }])
      expect(() => parseBulkEdit(bad)).toThrow();
  });
  it('takes related products once each, never the product itself, at most twelve', () => {
    expect(parseRelatedIds([id(1), id(1), id(2)], id(3))).toEqual([id(1), id(2)]);
    expect(() => parseRelatedIds([id(3)], id(3))).toThrow();
    expect(() => parseRelatedIds(Array.from({ length: 13 }, (_, i) => id(i + 1)), null)).toThrow();
    expect(() => parseRelatedIds('x', null)).toThrow();
  });
  it('takes a listing picture as a library ref or an https link, and an order without repeats', () => {
    expect(parseListingImage(`media:${id(1)}`)).toBe(`media:${id(1)}`);
    expect(parseListingImage('')).toBeNull();
    expect(() => parseListingImage('http://x.example/a.png')).toThrow();
    expect(parseOrder({ ids: [id(2), id(1)] })).toEqual([id(2), id(1)]);
    expect(() => parseOrder({ ids: [id(1), id(1)] })).toThrow();
  });
  it('trims a review reply, drops control characters and limits its length', () => {
    expect(parseReviewReply('  Thank you\r\n\u0007again ')).toBe('Thank you\n again');
    expect(parseReviewReply('   ')).toBeNull();
    expect(parseReviewReply(null)).toBeNull();
    expect(() => parseReviewReply('x'.repeat(1001))).toThrow();
    expect(() => parseReviewReply(5)).toThrow();
  });
});
