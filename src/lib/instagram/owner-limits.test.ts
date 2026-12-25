import { expect, it } from 'vitest';
import { pickPublicReply } from './comment-matching';
import { effectiveAutoHideHourlyLimit, effectiveDmHourlyLimit, sampledIn } from './owner-limits';

const ids = (n: number) => Array.from({ length: n }, (_, i) => String(18_000_000_000_000 + i * 7919));

it('the DM limit is the owner’s number only while on and in range, else 700', () => {
  expect(effectiveDmHourlyLimit(5, false)).toBe(700);
  for (const value of [null, undefined, 0, -1, 701, 1.5, NaN]) expect(effectiveDmHourlyLimit(value, true)).toBe(700);
  for (const value of [1, 2, 700]) expect(effectiveDmHourlyLimit(value, true)).toBe(value);
});

it('the automatic hide limit is the stored number only while in range, else 200, never none', () => {
  for (const value of [1, 200, 1000]) expect(effectiveAutoHideHourlyLimit(value)).toBe(value);
  for (const value of [null, undefined, 0, 1001, 1.5, NaN]) expect(effectiveAutoHideHourlyLimit(value)).toBe(200);
});

it('keeps every comment without a share, and about 1 in N otherwise, the same way each time', () => {
  for (const n of [null, undefined, 1]) expect(ids(50).every((id) => sampledIn(id, n))).toBe(true);
  const kept = ids(10_000).filter((id) => sampledIn(id, 4));
  expect(kept.length).toBeGreaterThan(2_000);
  expect(kept.length).toBeLessThan(3_000);
  expect(ids(10_000).filter((id) => sampledIn(id, 4))).toEqual(kept);
});

it('does not tie the kept comments to one reply variant', () => {
  const picks = new Set(ids(200).filter((id) => sampledIn(id, 2)).map((id) => pickPublicReply(['A', 'B'], id, () => true)));
  expect(picks).toEqual(new Set(['A', 'B']));
});
