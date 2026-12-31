import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ open: 0, most: 0, writes: [] as unknown[][], held: [] as { done: () => void; fail: (error: Error) => void }[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  // Each transaction stays open until the test ends it.
  withTenant: async (_ctx: unknown, work: (tx: unknown) => Promise<unknown>) => {
    h.most = Math.max(h.most, h.open += 1);
    try {
      await work({ $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => { h.writes.push([sql.join('?').trim().slice(0, 10), ...values]); } });
      await new Promise<void>((done, fail) => h.held.push({ done, fail }));
    } finally { h.open -= 1; }
  },
}));
import { countClickPlace, foldSmallGroups, MAX_WAITING, placeLines } from './click-places';

it('never shows fewer than 5 people on their own, and loses nobody', () => {
  const line = (key: string, people: number) => ({ key, people });
  expect([...foldSmallGroups([line('IN', 5), line('DE', 4), line('FR', 1), line('US', 3), line('US', 2)])]).toEqual([['IN', 5], ['other', 5], ['US', 5]]);
  // The device "other" is the same line.
  expect([...foldSmallGroups([line('mobile', 9), line('tablet', 2), line('other', 6)])]).toEqual([['mobile', 9], ['other', 8]]);
  expect([...foldSmallGroups([])]).toEqual([]);
});

it('makes lines that add up to the people who clicked, and names nothing for a few people', () => {
  const line = (key: string | null, people: number) => ({ key, people });
  expect(placeLines([line('DE', 2), line('IN', 6), line('US', 9), line(null, 3)], 25)).toEqual([line('US', 9), line('IN', 6), line('other', 2), line(null, 8)]);
  expect(placeLines([line('IN', 5)], 5)).toEqual([line('IN', 5)]);
  // Only small groups, or no country at all: no list. More counted than clicked (a person was erased since): no negative line.
  expect(placeLines([line('IN', 4), line('DE', 3)], 7)).toEqual([]);
  expect(placeLines([line(null, 9)], 9)).toEqual([]);
  expect(placeLines([line('IN', 6)], 5)).toEqual([line('IN', 6)]);
});

describe('writing the numbers', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const tap = (broadcastId: string) => countClickPlace({ accountId: 'acc', broadcastId, variantId: null }, { device: 'mobile', country: 'IN' });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const finish = async () => { for (await turn(); h.held.length; await turn()) h.held.splice(0).forEach((one) => one.done()); };
  /** [campaign, people] of every write so far. */
  const written = () => h.writes.filter(([sql]) => sql === 'INSERT INT').map((values) => [values[2], values[6]]);
  beforeEach(() => { h.most = 0; h.writes.length = 0; log.mockClear(); });
  afterEach(finish);

  it('uses two connections at most and adds up the taps that wait', async () => {
    for (let i = 0; i < 200; i += 1) tap('one');
    for (let i = 0; i < 30; i += 1) tap('two');
    await turn();
    expect(h.open).toBe(2);
    // Each write waits for a held row only shortly.
    expect(h.writes[0]).toEqual(['SET LOCAL ']);
    await finish();
    expect(h.most).toBe(2);
    expect(written().length).toBeLessThanOrEqual(5);
    for (const [name, people] of [['one', 200], ['two', 30]] as const)
      expect(written().filter(([id]) => id === name).reduce((sum, [, n]) => sum + (n as number), 0)).toBe(people);
    expect(log).not.toHaveBeenCalled();
  });

  it('leaves out what does not fit, with one line per burst, and goes on afterwards', async () => {
    for (let burst = 1; burst <= 2; burst += 1) {
      tap('a'); tap('b');
      await turn();
      for (let i = 0; i < MAX_WAITING + 40; i += 1) tap(`c${i}`);
      tap('c0');
      await finish();
      expect(log.mock.calls).toEqual(Array(burst).fill(['[click] device and country not counted', { category: 'busy' }]));
      expect(written()).toHaveLength(burst * (MAX_WAITING + 2));
      expect(written().filter(([id, n]) => id === 'c0' && n === 2)).toHaveLength(burst);
    }
  });

  it('logs the kind of a failed write without content and keeps writing', async () => {
    tap('a');
    await turn();
    h.held.splice(0)[0].fail(Object.assign(new Error('value 203.0.113.9'), { code: '55P03' }));
    await turn();
    expect(log.mock.calls).toEqual([['[click] device and country not counted', { category: 'Error', code: '55P03', people: 1 }]]);
    tap('b');
    await finish();
    expect(written()).toEqual([['a', 1], ['b', 1]]);
  });
});
