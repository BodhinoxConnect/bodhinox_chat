import { expect, it } from 'vitest';

import { mergeMessages } from './fallback';

it('takes the translation where there is one, else English, and nothing else', () => {
  const base = { A: { one: 'One', two: 'Two', deep: { x: 'X' } }, B: { only: 'English' }, C: 'leaf', D: { n: 'N' } };
  const override = { A: { one: 'एक', two: '', extra: 'no', deep: 'not an object' }, C: { odd: 'shape' }, D: { n: 'एन' }, E: 'no' };
  const before = JSON.stringify([base, override]);
  expect(mergeMessages(base, override)).toEqual({
    A: { one: 'एक', two: 'Two', deep: { x: 'X' } }, B: { only: 'English' }, C: 'leaf', D: { n: 'एन' },
  });
  expect(JSON.stringify([base, override])).toBe(before);
});

it('does not read inherited keys of the translation', () => {
  expect(mergeMessages({ toString: 'Text' }, {})).toEqual({ toString: 'Text' });
});
