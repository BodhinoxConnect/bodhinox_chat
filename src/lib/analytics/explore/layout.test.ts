import { describe, expect, it } from 'vitest';

import { COLUMNS, fillSides, gapFor, inside, MAX_HEIGHT, MIN_HEIGHT, MIN_WIDTH, nudge, place, swap, tidy, type Place } from './layout';

type Box = Place & { id: string };
const box = (id: string, x: number, y: number, w: number, h: number): Box => ({ id, x, y, w, h });
const at = (cards: Box[]) => Object.fromEntries(cards.map((c) => [c.id, [c.x, c.y]]));
const overlap = (cards: Box[]) => cards.some((a, i) => cards.some((b, j) => i < j && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h));

const row = [box('a', 0, 0, 12, 20), box('b', 12, 0, 12, 20), box('c', 0, 20, 24, 20)];

describe('layout', () => {
  it('keeps a chart inside the page and within its smallest and largest size', () => {
    expect(inside({ x: 30, y: -4, w: 2, h: 500 })).toEqual({ x: COLUMNS - MIN_WIDTH, y: 0, w: MIN_WIDTH, h: MAX_HEIGHT });
    expect(inside({ x: 3.4, y: 1.6, w: 99, h: 1 })).toEqual({ x: 0, y: 2, w: COLUMNS, h: MIN_HEIGHT });
  });

  it('takes overlaps and gaps out of saved places', () => {
    const next = tidy([box('a', 0, 5, 12, 20), box('b', 6, 9, 12, 20), box('c', 0, 900, 24, 20)]);
    expect(overlap(next)).toBe(false);
    expect(at(next)).toEqual({ a: [0, 0], b: [6, 20], c: [0, 40] });
  });

  it('pushes the others down when a chart is stretched, and lets them back up', () => {
    const wide = place(row, box('a', 0, 0, 24, 20));
    expect(at(wide)).toEqual({ a: [0, 0], b: [12, 20], c: [0, 40] });
    expect(at(place(row, box('a', 0, 0, 12, 30)))).toEqual({ a: [0, 0], b: [12, 0], c: [0, 30] });
    expect(overlap(wide)).toBe(false);
  });

  it('passes a chart whose middle it has covered', () => {
    const list = [box('a', 0, 0, 24, 20), box('b', 0, 20, 24, 20)];
    expect(at(place(list, box('a', 0, 5, 24, 20)))).toEqual({ a: [0, 0], b: [0, 20] });
    expect(at(place(list, box('a', 0, 12, 24, 20)))).toEqual({ b: [0, 0], a: [0, 20] });
    expect(at(place(list, box('b', 0, 8, 24, 20)))).toEqual({ b: [0, 0], a: [0, 20] });
  });

  it('changes sides with a neighbour when both fit', () => {
    // One column short of its place, there is no room for the other: that one moves down instead.
    expect(at(place(row, { ...row[0], x: 11 }))).toEqual({ a: [11, 0], b: [12, 20], c: [0, 40] });
    expect(at(place(row, { ...row[0], x: 12 }))).toEqual({ b: [0, 0], a: [12, 0], c: [0, 20] });
    const uneven = [box('a', 0, 0, 6, 20), box('b', 6, 0, 8, 20)];
    expect(at(place(uneven, { ...uneven[1], x: 0 }))).toEqual({ b: [0, 0], a: [8, 0] });
  });

  it('puts a new chart in the first gap it fits in', () => {
    expect(gapFor([box('a', 0, 0, 14, 20)], { w: 10, h: 20 })).toEqual({ x: 14, y: 0, w: 10, h: 20 });
    expect(gapFor([box('a', 0, 0, 14, 20)], { w: 12, h: 20 })).toEqual({ x: 0, y: 20, w: 12, h: 20 });
  });

  it('fills the empty space on both sides, up to the neighbours', () => {
    expect(fillSides(row, row[0])).toEqual(row[0]);
    const alone = box('d', 8, 40, 8, 20);
    expect(fillSides([...row, alone], alone)).toMatchObject({ x: 0, w: COLUMNS });
    const beside = box('e', 16, 40, 4, 20);
    expect(fillSides([...row, box('d', 0, 40, 8, 20), beside], beside)).toMatchObject({ x: 8, w: 16 });
  });

  it('exchanges neighbours in reading order', () => {
    expect(at(swap(row, 'a', 1))).toEqual({ b: [0, 0], a: [12, 0], c: [0, 20] });
    expect(at(swap(row, 'b', -1))).toEqual({ b: [0, 0], a: [12, 0], c: [0, 20] });
    expect(swap(row, 'c', 1)).toBe(row);
    expect(overlap(swap(row, 'c', -1))).toBe(false);
  });

  it('moves with the arrow keys, and stays where there is nowhere to go', () => {
    expect(at(nudge(row, 'c', 0, -1)).c[1]).toBe(0);
    expect(nudge(row, 'b', 1, 0)).toBe(row);
    expect(at(nudge([box('a', 0, 0, 12, 20)], 'a', 1, 0))).toEqual({ a: [1, 0] });
  });
});
