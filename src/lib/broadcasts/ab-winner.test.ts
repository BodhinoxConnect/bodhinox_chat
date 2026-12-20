import { describe, expect, it } from 'vitest';
import { pickWinner } from './ab-winner';

const v = (over: object = {}) => ({ recipients: 200, delivered: 100, read: 40, replied: 10, clicks: null as number | null, ...over });

describe('pickWinner', () => {
  it('compares rates of the delivered, by the chosen measure', () => {
    // More reads in number, fewer in share.
    expect(pickWinner('read', [v({ delivered: 200, read: 50 }), v()], false).winner).toBe('B');
    expect(pickWinner('reply', [v({ replied: 11 }), v({ read: 90 })], false).winner).toBe('A');
    expect(pickWinner('click', [v({ clicks: 3 }), v({ clicks: 4, read: 0 })], false)).toEqual({
      winner: 'B', result: { tie: false, a: { recipients: 200, delivered: 100, hits: 3 }, b: { recipients: 200, delivered: 100, hits: 4 } } });
  });
  it('gives A an equal rate, nobody acting included', () => {
    expect(pickWinner('read', [v({ delivered: 50, read: 20 }), v()], false)).toMatchObject({ winner: 'A', result: { tie: true } });
    expect(pickWinner('click', [v(), v()], false)).toMatchObject({ winner: 'A', result: { tie: true } });
  });
  it('names nobody with too few people or nothing delivered, and still keeps the figures', () => {
    expect(pickWinner('read', [v(), v({ read: 90 })], true)).toMatchObject({ winner: null, result: { tie: false, b: { hits: 90 } } });
    for (const pair of [[v({ delivered: 0, read: 0 }), v()], [v(), v({ delivered: 0, read: 0 })]]) expect(pickWinner('read', pair, false).winner).toBeNull();
  });
});
