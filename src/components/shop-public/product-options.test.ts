import { describe, expect, it } from 'vitest';
import { PRODUCT_LAYOUT_CLASSES, productArrangement } from './product-layout';
import { clampQty, LINE_MAX, movedPicks, photosOfColor, pickValue, qtyCap, valueState, variantFor, type OptionVariant } from './product-options';

const v = (id: string, size: string, color: string, inStock: boolean, available: number | null = null): OptionVariant =>
  ({ id, options: { Size: size, Color: color }, inStock, available });
// S/Red in stock, S/Blue sold out, M/Red sold out, M/Blue in stock (3 left); no L/Red.
const variants = [v('a', 'S', 'Red', true), v('b', 'S', 'Blue', false, 0), v('c', 'M', 'Red', false, 0), v('d', 'M', 'Blue', true, 3), v('e', 'L', 'Blue', true)];
const names = ['Size', 'Color'];

describe('product option pickers', () => {
  it('greys out a value with no in-stock variant given the other picks', () => {
    const picked = { Size: 'S', Color: 'Red' };
    expect(valueState(variants, names, picked, 'Color', 'Red')).toBe('in_stock');
    expect(valueState(variants, names, picked, 'Color', 'Blue')).toBe('sold_out');
    expect(valueState(variants, names, picked, 'Size', 'M')).toBe('sold_out');
    expect(valueState(variants, names, picked, 'Size', 'L')).toBe('moves');
    expect(valueState(variants, names, { Size: 'M', Color: 'Blue' }, 'Size', 'L')).toBe('in_stock');
  });

  it('always lands on a real variant, preferring one in stock', () => {
    expect(pickValue(variants, names, { Size: 'S', Color: 'Red' }, 'Color', 'Blue')).toEqual({ Size: 'S', Color: 'Blue' });
    expect(pickValue(variants, names, { Size: 'S', Color: 'Red' }, 'Size', 'L')).toEqual({ Size: 'L', Color: 'Blue' });
    expect(variantFor(variants, names, { Size: 'M', Color: 'Blue' })?.id).toBe('d');
    expect(variantFor(variants, names, { Size: 'L', Color: 'Red' })).toBeNull();
  });

  it('leaves a way to every variant in stock, however few there are', () => {
    const two = [v('a', 'S', 'Red', true), v('b', 'M', 'Blue', true), v('c', 'L', 'Blue', false, 0)];
    const picked = { Size: 'S', Color: 'Red' };
    expect(valueState(two, names, picked, 'Size', 'M')).toBe('moves');
    expect(valueState(two, names, picked, 'Color', 'Blue')).toBe('moves');
    // Nothing to buy and no such pair: only this one stays closed.
    expect(valueState(two, names, picked, 'Size', 'L')).toBe('none');
    const next = pickValue(two, names, picked, 'Size', 'M');
    expect(next).toEqual({ Size: 'M', Color: 'Blue' });
    expect(movedPicks(names, picked, next, 'Size')).toEqual([{ name: 'Color', value: 'Blue' }]);
    expect(movedPicks(names, picked, { Size: 'S', Color: 'Blue' }, 'Color')).toEqual([]);
  });

  it('keeps as many of the other picks as it can', () => {
    const three = ['Size', 'Color', 'Cloth'];
    const w = (id: string, Size: string, Color: string, Cloth: string, inStock = true): OptionVariant => ({ id, options: { Size, Color, Cloth }, inStock, available: null });
    const some = [w('a', 'S', 'Red', 'Silk'), w('b', 'M', 'Blue', 'Wool'), w('c', 'M', 'Blue', 'Silk'), w('d', 'M', 'Red', 'Wool', false)];
    expect(pickValue(some, three, some[0].options, 'Size', 'M')).toEqual(some[2].options);
  });

  it('caps the quantity at the stock left and the line limit', () => {
    expect(qtyCap(null)).toBe(LINE_MAX);
    expect(qtyCap(3)).toBe(3);
    expect(qtyCap(500)).toBe(LINE_MAX);
    expect(qtyCap(-2)).toBe(0);
    expect(clampQty(5, 3)).toBe(3);
    expect(clampQty(0, 3)).toBe(1);
    expect(clampQty(2, 0)).toBe(0);
  });
});

describe('the photos of the chosen color', () => {
  const v = (Color: string, imageIndex: number | null) => ({ id: Color, options: { Color, Size: 'S' }, inStock: true, available: null, imageIndex });
  const isColor = (name: string) => name === 'Color';
  it('leave out those of the other colors, and keep the photos no color has', () => {
    const variants = [v('Red', 0), v('Blue', 2), v('Blue', 3)];
    expect(photosOfColor(variants, { Color: 'Red', Size: 'S' }, 5, isColor)).toEqual([0, 1, 4]);
    expect(photosOfColor(variants, { Color: 'Blue', Size: 'S' }, 5, isColor)).toEqual([1, 2, 3, 4]);
    expect(photosOfColor(variants, { Size: 'S' }, 3, isColor)).toEqual([0, 1, 2]);
  });
  it('are all of them where a color would have none', () => {
    expect(photosOfColor([v('Red', null), v('Blue', 0)], { Color: 'Red' }, 1, isColor)).toEqual([0]);
    // Not the size chart alone.
    expect(photosOfColor([v('Red', null), v('Blue', 0)], { Color: 'Red' }, 2, isColor)).toEqual([0, 1]);
  });
});

describe('the room of photos and details', () => {
  it('is the layout\'s until the shop chooses', () => {
    for (const layout of ['split', 'stacked', 'sticky', 'compact'] as const) expect(productArrangement(layout)).toEqual(PRODUCT_LAYOUT_CLASSES[layout]);
    expect(productArrangement('stacked', undefined, false, { between: 40, details: 'wide' })).toEqual(PRODUCT_LAYOUT_CLASSES.stacked);
  });
  it('gives the details their share on the side they stand on', () => {
    const { grid } = productArrangement('split', undefined, false, { between: 40, details: 'narrow' });
    expect(grid).toContain('@3xl:gap-[var(--shop-photo-between)]');
    expect(grid).toContain('@3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]');
    expect(grid).not.toMatch(/gap-10|grid-cols-2/);
    expect(productArrangement('sticky', 'right', false, { details: 'narrow' }).grid).toContain('@3xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]');
    expect(productArrangement('compact', 'right', false, { details: 'half' }).gallery).not.toContain('max-w-sm');
  });
});
