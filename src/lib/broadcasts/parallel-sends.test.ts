import { describe, expect, it } from 'vitest';
import { MAX_PARALLEL_SENDS, parallelSends, SendsUnderWay, wantedParallelSends } from './parallel-sends';

describe('CAMPAIGN_PARALLEL_SENDS', () => {
  it('is off when unset, 1 or invalid, and never above the ceiling', () => {
    for (const value of [undefined, '', ' ', '0', '1', '-5', '5.5', '5x', 'true', '1e1', '05', '99999', 'NaN'])
      expect(parallelSends({ CAMPAIGN_PARALLEL_SENDS: value, DB_POOL_SIZE: '100' }), String(value)).toBe(1);
    expect(parallelSends({ CAMPAIGN_PARALLEL_SENDS: ' 5 ', DB_POOL_SIZE: '100' })).toBe(5);
    expect(wantedParallelSends({ CAMPAIGN_PARALLEL_SENDS: '80' })).toBe(MAX_PARALLEL_SENDS);
  });

  it('uses only connections the worker has to spare, shared by the bulk slots', () => {
    const at = (DB_POOL_SIZE: string | undefined, more: Record<string, string> = {}) => parallelSends({ CAMPAIGN_PARALLEL_SENDS: '5', DB_POOL_SIZE, ...more });
    // 2 inbound, 1 timer and 2 bulk slots need 9.
    expect([undefined, '10', '11', '12', '13', '16', '17', '40'].map((pool) => at(pool))).toEqual([1, 1, 2, 2, 3, 4, 5, 5]);
    // One slot per lane needs 6: what a small pool runs.
    expect(['1', '5', '6', '7', '8'].map((pool) => at(pool))).toEqual([1, 1, 1, 2, 3]);
    expect(at('17', { WORKER_BULK_SLOTS: '4' })).toBe(2);
    expect(['4', '5', '8'].map((pool) => at(pool, { WORKER_CONCURRENCY: '1' }))).toEqual([1, 2, 5]);
    expect(at('many')).toBe(1);
  });
});

describe('the sends under way', () => {
  type End = { throttled: boolean; halted?: string; own?: true };
  const later = () => { let resolve!: (end?: End) => void, reject!: (error: Error) => void; const promise = new Promise<End | undefined>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  const own = { throttled: false, own: true as const };

  it('one place: the next one starts after the last answer; a person under way is waited for', async () => {
    const sends = new SendsUnderWay<End>(2);
    const [one, two] = [later(), later()];
    sends.start(0, ['a', '1'], () => one.promise);
    await sends.placeFor(['b']);
    let free = false;
    const same = sends.placeFor(['1']).then(() => { free = true; });
    await new Promise((done) => setTimeout(done, 5));
    expect(free).toBe(false);
    one.resolve();
    await same;
    sends.start(1, ['b'], () => two.promise);
    two.resolve();
    expect(await sends.end(own)).toBe(own);
  });

  it('ends with an error first, then what stops the campaign, then the first person, then the reason of the checks', async () => {
    const end = async (ends: (End | Error | undefined)[], last: End) => {
      const sends = new SendsUnderWay<End>(9);
      const waits = ends.map(() => later());
      waits.forEach((wait, i) => sends.start(i, [String(i)], () => wait.promise));
      // The answers come in the other order.
      for (let i = ends.length - 1; i >= 0; i--) {
        const what = ends[i];
        if (what instanceof Error) waits[i].reject(what); else waits[i].resolve(what);
        await Promise.resolve();
      }
      return sends.end(last);
    };
    const fast = { throttled: true }, spam = { throttled: false, halted: 'spam_limit' }, pay = { throttled: false, halted: 'payment_issue' };
    expect(await end([undefined, undefined], own)).toBe(own);
    expect(await end([undefined, fast], own)).toBe(fast);
    expect(await end([fast, spam, pay], own)).toBe(spam);
    expect(await end([fast], { ...own, halted: 'offer_ended' })).toMatchObject({ halted: 'offer_ended' });
    await expect(end([spam, new Error('not saved')], own)).rejects.toThrow('not saved');
  });
});
