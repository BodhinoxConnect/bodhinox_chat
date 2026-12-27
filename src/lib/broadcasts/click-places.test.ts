import { expect, it } from 'vitest';
import { foldSmallGroups } from './click-places';

it('never shows fewer than 5 people on their own, and loses nobody', () => {
  const line = (key: string, people: number) => ({ key, people });
  expect([...foldSmallGroups([line('IN', 5), line('DE', 4), line('FR', 1), line('US', 3), line('US', 2)])]).toEqual([['IN', 5], ['other', 5], ['US', 5]]);
  // The device "other" is the same line.
  expect([...foldSmallGroups([line('mobile', 9), line('tablet', 2), line('other', 6)])]).toEqual([['mobile', 9], ['other', 8]]);
  expect([...foldSmallGroups([])]).toEqual([]);
});
