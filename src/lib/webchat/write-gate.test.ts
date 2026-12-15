import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publicError } from '@/app/api/public/webchat/_lib/public';
import { __resetWebchatWriteGateForTests, WebchatBusy, webchatMaxConcurrentWrites, withWebchatWriteSlot } from './write-gate';

beforeEach(() => __resetWebchatWriteGateForTests());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

describe('website chat write gate', () => {
  it('reads WEBCHAT_MAX_CONCURRENT_WRITES within 1..50, default 4', () => {
    expect(webchatMaxConcurrentWrites({})).toBe(4);
    expect(webchatMaxConcurrentWrites({ WEBCHAT_MAX_CONCURRENT_WRITES: '8' })).toBe(8);
    expect(webchatMaxConcurrentWrites({ WEBCHAT_MAX_CONCURRENT_WRITES: '0' })).toBe(4);
    expect(webchatMaxConcurrentWrites({ WEBCHAT_MAX_CONCURRENT_WRITES: '500' })).toBe(4);
  });

  it('runs at most the cap at once and hands the slot to the next waiter in order', async () => {
    vi.stubEnv('WEBCHAT_MAX_CONCURRENT_WRITES', '2');
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const gates = Array.from({ length: 5 }, deferred);
    const all = gates.map((gate, i) => withWebchatWriteSlot(async () => {
      running += 1;
      peak = Math.max(peak, running);
      order.push(i);
      await gate.promise;
      running -= 1;
      return i;
    }));
    for (const gate of gates) {
      await new Promise((r) => setTimeout(r, 0));
      gate.resolve();
    }
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it('a waiter gets WebchatBusy after 5 s and the slot is not lost', async () => {
    vi.useFakeTimers();
    vi.stubEnv('WEBCHAT_MAX_CONCURRENT_WRITES', '1');
    const hold = deferred();
    const first = withWebchatWriteSlot(() => hold.promise);
    const waiting = withWebchatWriteSlot(async () => 'never');
    const assertion = expect(waiting).rejects.toBeInstanceOf(WebchatBusy);
    await vi.advanceTimersByTimeAsync(5_001);
    await assertion;
    hold.resolve();
    await first;
    expect(await withWebchatWriteSlot(async () => 'free')).toBe('free');
  });

  it('a failing write releases its slot', async () => {
    vi.stubEnv('WEBCHAT_MAX_CONCURRENT_WRITES', '1');
    await expect(withWebchatWriteSlot(async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await withWebchatWriteSlot(async () => 'ok')).toBe('ok');
  });

  it('the routes answer busy (gate or pool timeout) with 503 and Retry-After, never 500', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const error of [new WebchatBusy(),
      new Prisma.PrismaClientKnownRequestError('Unable to start a transaction in the given time.', { code: 'P2028', clientVersion: 'x' }),
      new Prisma.PrismaClientKnownRequestError('Timed out fetching a new connection', { code: 'P2024', clientVersion: 'x' })]) {
      const response = publicError(error, 'message');
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('2');
      expect(await response.json()).toEqual({ code: 'busy' });
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Unable');
  });
});
