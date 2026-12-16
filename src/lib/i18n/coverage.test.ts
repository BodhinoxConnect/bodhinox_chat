import { expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { coverage, extraKeys, HI_KEEP_ENGLISH, keysUnder, PART1_HI, PART2_HI } from './coverage';

const source = { A: { x: 'X', y: 'Y' }, AB: { z: 'Z' }, S: { one: 'One' } };

it('counts translated strings per prefix, an empty one as missing', () => {
  expect(coverage(source, { A: { x: 'क', y: '' }, AB: { z: 'ज़' } }, ['A', 'AB', 'S.one'])).toEqual([
    { prefix: 'A', done: 1, total: 2, missing: ['A.y'] },
    { prefix: 'AB', done: 1, total: 1, missing: [] },
    { prefix: 'S.one', done: 0, total: 1, missing: ['S.one'] },
  ]);
});

it('leaves excluded prefixes out of the count', () => {
  expect(coverage(source, { A: { x: 'क' } }, ['A', 'S'], ['A.y', 'S'])).toEqual([
    { prefix: 'A', done: 1, total: 1, missing: [] },
    { prefix: 'S', done: 0, total: 0, missing: [] },
  ]);
});

it('lists the keys under a set of prefixes', () => {
  expect(keysUnder(source, ['A', 'S.one'])).toEqual(['A.x', 'A.y', 'S.one']);
});

it('lists keys English does not have', () => {
  expect(extraKeys(source, { A: { x: 'क', q: 'no' }, T: 'no' })).toEqual(['A.q', 'T']);
});

it.each([['PART1_HI', PART1_HI], ['PART2_HI', PART2_HI], ['HI_KEEP_ENGLISH', HI_KEEP_ENGLISH]])(
  '%s names only keys that exist in en.json', (_name, prefixes) => {
    expect(coverage(en, {}, prefixes).filter((part) => part.total === 0).map((part) => part.prefix)).toEqual([]);
  },
);

it('keeps parts 1 and 2 apart', () => {
  const inside = (a: string, b: string) => a === b || a.startsWith(`${b}.`);
  expect(PART2_HI.filter((two) => PART1_HI.some((one) => inside(one, two) || inside(two, one)))).toEqual([]);
});
