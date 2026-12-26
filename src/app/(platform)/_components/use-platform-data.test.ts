// usePlatformData: only the latest request may write, whichever answers last. The tests run without a page, so React's state, refs and
// effects are lists kept here between renders.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cells: [] as unknown[], at: 0, deps: undefined as unknown[] | undefined, cleanup: undefined as (() => void) | undefined,
  asked: [] as { ok: (body: unknown) => void; fail: () => void }[] }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const cell = (first: unknown) => { const at = h.at++; if (!(at in h.cells)) h.cells[at] = first; return at; };
  const useState = (initial: unknown) => {
    const at = cell(initial);
    return [h.cells[at], (next: unknown) => { h.cells[at] = typeof next === 'function' ? next(h.cells[at]) : next; }];
  };
  const useRef = (initial: unknown) => h.cells[cell({ current: initial })];
  const useEffect = (run: () => () => void, deps: unknown[]) => {
    if (h.deps && deps.every((d, i) => d === h.deps![i])) return;
    h.cleanup?.();
    h.deps = deps;
    h.cleanup = run();
  };
  return { ...react, default: { ...react, useState, useRef, useEffect }, useState, useRef, useEffect };
});
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/auth/client', () => ({ authFetch: () => new Promise((resolve, reject) => {
  h.asked.push({ ok: (body) => resolve(new Response(JSON.stringify(body))), fail: () => reject(new TypeError('network')) });
}) }));

import { usePlatformData } from './platform-api';

const rewind = () => { h.at = 0; };
function Page(path = '/a') { rewind(); return usePlatformData<string>(path); }
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
  Object.assign(h, { cells: [], at: 0, deps: undefined, cleanup: undefined, asked: [] });
  Page();
  h.asked[0].ok('first');
  await settled();
  expect(Page().data).toBe('first');
});

it('a slower earlier refresh never replaces a later one, and its failure is not reported', async () => {
  const slow = Page().refresh(), quick = Page().refresh(), broken = Page().refresh(), last = Page().refresh();
  h.asked[4].ok('last');
  await last;
  expect(Page().data).toBe('last');
  h.asked[1].ok('old');
  h.asked[2].ok('older');
  h.asked[3].fail();
  await expect(Promise.all([slow, quick, broken])).resolves.toBeDefined();
  expect(Page().data).toBe('last');
});

it('nor does it replace a retry, a new path or data set by hand', async () => {
  const before = Page().refresh();
  Page().retry();
  Page();
  h.asked[2].ok('retried');
  await settled();
  h.asked[1].ok('old');
  await before;
  expect(Page().data).toBe('retried');

  const during = Page().refresh();
  Page().setData('saved');
  h.asked[3].ok('old');
  await during;
  expect(Page().data).toBe('saved');

  const left = Page().refresh();
  Page('/b');
  h.asked[5].ok('of b');
  await settled();
  h.asked[4].ok('of a');
  await left;
  expect(Page('/b').data).toBe('of b');
});

it('keeps the data when the latest refresh fails, and says so', async () => {
  const failed = Page().refresh();
  h.asked[1].fail();
  await expect(failed).rejects.toThrow('network');
  expect(Page().data).toBe('first');
});
