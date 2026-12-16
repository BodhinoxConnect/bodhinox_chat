import { expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { coverage, extraKeys, PART1_HI } from './coverage';

const source = { A: { x: 'X', y: 'Y' }, AB: { z: 'Z' }, S: { one: 'One' } };

it('counts translated strings per prefix, an empty one as missing', () => {
  expect(coverage(source, { A: { x: 'क', y: '' }, AB: { z: 'ज़' } }, ['A', 'AB', 'S.one'])).toEqual([
    { prefix: 'A', done: 1, total: 2, missing: ['A.y'] },
    { prefix: 'AB', done: 1, total: 1, missing: [] },
    { prefix: 'S.one', done: 0, total: 1, missing: ['S.one'] },
  ]);
});

it('lists keys English does not have', () => {
  expect(extraKeys(source, { A: { x: 'क', q: 'no' }, T: 'no' })).toEqual(['A.q', 'T']);
});

it('names only namespaces that exist in en.json', () => {
  expect(coverage(en, {}, PART1_HI).filter((part) => part.total === 0).map((part) => part.prefix)).toEqual([]);
});
