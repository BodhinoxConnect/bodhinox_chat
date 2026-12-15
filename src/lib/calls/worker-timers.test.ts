import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWorkerTimers, type WorkerLike } from './worker-timers';

/** Runs the real public/call-timer-worker.js against the (fake) timers of this test. */
function realWorker(): WorkerLike & { terminated: boolean } {
  const worker: WorkerLike & { terminated: boolean } = {
    terminated: false, onmessage: null, onerror: null,
    postMessage: (data) => { if (!worker.terminated) self.onmessage!({ data }); },
    terminate: () => { worker.terminated = true; },
  };
  const self: { onmessage?: (event: { data: unknown }) => void; postMessage: (data: unknown) => void } = {
    postMessage: (data) => worker.onmessage?.({ data }),
  };
  vm.runInNewContext(readFileSync(path.join(process.cwd(), 'public/call-timer-worker.js'), 'utf8'), {
    self, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  return worker;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('createWorkerTimers', () => {
  it('runs timeouts once and intervals repeatedly through the worker, and clears both', () => {
    const timers = createWorkerTimers(realWorker);
    const once = vi.fn();
    const cleared = vi.fn();
    const repeated = vi.fn();
    timers.setTimeout(once, 4_000);
    timers.clearTimeout(timers.setTimeout(cleared, 4_000));
    const interval = timers.setInterval(repeated, 2_000);
    vi.advanceTimersByTime(8_000);
    expect([once.mock.calls.length, cleared.mock.calls.length, repeated.mock.calls.length]).toEqual([1, 0, 4]);
    timers.clearInterval(interval);
    vi.advanceTimersByTime(8_000);
    expect(repeated).toHaveBeenCalledTimes(4);
  });

  it('falls back to the page timers when there is no worker, or its script fails with timers waiting', () => {
    const none = vi.fn();
    createWorkerTimers(() => { throw new Error('no worker'); }).setTimeout(none, 1_000);
    const broken: WorkerLike = { postMessage: () => {}, terminate: vi.fn(), onmessage: null, onerror: null };
    const timers = createWorkerTimers(() => broken);
    const waiting = vi.fn();
    const after = vi.fn();
    timers.setTimeout(waiting, 1_000);
    broken.onerror!({});
    const interval = timers.setInterval(after, 1_000);
    vi.advanceTimersByTime(2_000);
    expect([none.mock.calls.length, waiting.mock.calls.length, after.mock.calls.length]).toEqual([1, 1, 2]);
    expect(broken.terminate).toHaveBeenCalledTimes(1);
    timers.clearInterval(interval);
    vi.advanceTimersByTime(2_000);
    expect(after).toHaveBeenCalledTimes(2);
  });

  it('dispose stops everything and ends the worker', () => {
    const worker = realWorker();
    const timers = createWorkerTimers(() => worker);
    const fn = vi.fn();
    timers.setInterval(fn, 1_000);
    timers.dispose();
    vi.advanceTimersByTime(5_000);
    expect(fn).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(true);
  });
});
