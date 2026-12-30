// What happens to a click that cannot be stored at once; the real rows are in click-places.integration.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ tries: 0, open: 0, most: 0, fail: null as null | (() => Error), places: [] as unknown[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({
  $queryRaw: async () => [{ account_id: 'acc', broadcast_id: 'camp', recipient_id: 'rec', tracked_url: 'https://shop.example/' }] }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => Promise<unknown>) => {
    h.tries += 1; h.open += 1; h.most = Math.max(h.most, h.open);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      if (h.fail) throw h.fail();
      return await work({ $executeRaw: async () => 1, $queryRaw: async () => [{ variant_id: null }] });
    } finally { h.open -= 1; }
  },
}));
vi.mock('./click-places', () => ({ countClickPlace: (...args: unknown[]) => { h.places.push(args); } }));
import { AGAIN, recordClick } from './clicks';

const failure = (code: string) => () => Object.assign(new Error('value 203.0.113.9'), { code });
const click = () => recordClick('a'.repeat(32), { device: 'mobile', country: null });
const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
const lostClicks = () => log.mock.calls.reduce((sum, [, detail]) => sum + (detail as { clicks: number }).clicks, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  Object.assign(h, { tries: 0, open: 0, most: 0, fail: null, places: [] });
  log.mockClear();
});
afterEach(() => vi.useRealTimers());
/** Lets `count` pauses pass, with the writes between them. */
const pauses = async (count: number) => {
  for (let i = 0; i < count; i += 1) {
    await vi.advanceTimersByTimeAsync(AGAIN.pauseMs);
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
};

it('records a click behind a held row again after the answer, once, and only then counts its device', async () => {
  h.fail = failure('55P03');
  expect(await click()).toBe('https://shop.example/');
  await pauses(2);
  expect([h.tries, h.places.length]).toEqual([3, 0]);
  h.fail = null;
  await pauses(5);
  expect([h.tries, h.places.length]).toEqual([4, 1]);
  expect(log).not.toHaveBeenCalled();
});

it.each(['P2028', '40001', '57014', '08006'])('never repeats a click after %s: it may have been stored', async (code) => {
  h.fail = failure(code);
  expect(await click()).toBe('https://shop.example/');
  h.fail = null;
  await pauses(AGAIN.tries + 2);
  expect([h.tries, h.places.length]).toEqual([1, 0]);
  expect(log.mock.calls).toEqual([['[click] not recorded', { category: 'Error', code, clicks: 1 }]]);
});

it('stops repeating when a later try fails in another way', async () => {
  h.fail = failure('55P03');
  await click();
  h.fail = failure('P2028');
  await pauses(5);
  expect(h.tries).toBe(2);
  expect(lostClicks()).toBe(1);
});

it('gives up after a number of tries, keeps a limited number of clicks and logs how many are lost', async () => {
  h.fail = failure('55P03');
  await click();
  await pauses(AGAIN.tries + 2);
  expect(h.tries).toBe(1 + AGAIN.tries);
  expect(log.mock.calls).toEqual([['[click] not recorded', { category: 'busy', code: '55P03', clicks: 1 }]]);

  log.mockClear(); h.tries = 0; h.most = 0;
  await Promise.all(Array.from({ length: AGAIN.waiting + 30 }, click));
  h.fail = null; h.most = 0;
  await pauses(1);
  for (let turn = 0; turn < AGAIN.waiting * 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(h.most).toBe(AGAIN.writers);
  expect(h.places).toHaveLength(AGAIN.waiting);
  expect(log.mock.calls).toEqual([['[click] not recorded', { category: 'busy', code: '55P03', clicks: 30 }]]);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/203\.0|shop\.example/);
});
