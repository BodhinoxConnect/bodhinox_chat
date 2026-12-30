// The limit for heavy reports: never more than two at once, first come first served, a place is always given back, and one who
// waits too long (or left) gets a "busy" answer without the work having started.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { HEAVY_WAIT_MS, ReportBusyError, withHeavyReport } from './heavy';

const later = () => { let end!: (error?: Error) => void; const done = new Promise<void>((ok, no) => { end = (e) => (e ? no(e) : ok()); }); return { done, end }; };
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

/** Starts reports that run until they are ended. */
function start(count: number, signal?: AbortSignal) {
  const started: number[] = [];
  const jobs = Array.from({ length: count }, (_, i) => {
    const job = later();
    const result = withHeavyReport(() => { started.push(i); return job.done; }, signal).then(() => 'done', (e: Error) => e);
    return { ...job, result };
  });
  return { started, jobs };
}

it('runs two at a time in order, and gives the place on after an error too', async () => {
  const { started, jobs } = start(5);
  await settle();
  expect(started).toEqual([0, 1]);
  jobs[1].end(new Error('query failed'));
  await settle();
  expect(started).toEqual([0, 1, 2]);
  jobs[0].end();
  jobs[2].end();
  await settle();
  expect(started).toEqual([0, 1, 2, 3, 4]);
  jobs[3].end();
  jobs[4].end();
  expect(await jobs[1].result).toMatchObject({ message: 'query failed' });
  // Every place is free again.
  const again = start(2);
  await settle();
  expect(again.started).toEqual([0, 1]);
  again.jobs.forEach((job) => job.end());
  await settle();
});

it('answers busy after the wait, or at once when too many wait, and never starts that work', async () => {
  const { started, jobs } = start(23);
  await settle();
  expect(await jobs[22].result).toBeInstanceOf(ReportBusyError); // two run, twenty wait
  await vi.advanceTimersByTimeAsync(HEAVY_WAIT_MS);
  expect(await jobs[2].result).toBeInstanceOf(ReportBusyError);
  jobs[0].end();
  jobs[1].end();
  await settle();
  expect(started).toEqual([0, 1]);
  const again = start(2);
  await settle();
  expect(again.started).toEqual([0, 1]);
  again.jobs.forEach((job) => job.end());
  await settle();
});

it('a closed request leaves the queue; while it runs it keeps its place until the work ends', async () => {
  const running = start(2), closed = new AbortController();
  const leaving = start(1, closed.signal), next = start(1);
  closed.abort();
  expect(await leaving.jobs[0].result).toBeInstanceOf(ReportBusyError);
  expect(await start(1, closed.signal).jobs[0].result).toBeInstanceOf(ReportBusyError);
  running.jobs[0].end();
  await settle();
  expect([leaving.started, next.started]).toEqual([[], [0]]);
  running.jobs[1].end();
  next.jobs[0].end();
  await settle();
  const quit = new AbortController(), busy = start(2, quit.signal), after = start(1);
  await settle();
  quit.abort();
  await settle();
  expect(after.started).toEqual([]);
  busy.jobs.forEach((job) => job.end());
  await settle();
  expect(after.started).toEqual([0]);
  after.jobs[0].end();
  await settle();
});
