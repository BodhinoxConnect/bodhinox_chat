// spam-a: what the buttons of an open chat do: the requests of Mark as spam, Not spam and Block, what the page is told,
// and asking for a running block's result until it is known. React's hooks are a small stateful stand-in (the unit suite
// has no DOM), as in use-conversation-presence.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type Slot = { value?: unknown; deps?: unknown[]; cleanup?: unknown; has?: boolean };
  const r = { slots: [] as Slot[], index: 0, queue: [] as (() => void)[] };
  const slot = () => (r.slots[r.index++] ??= {});
  const changed = (a?: unknown[], b?: unknown[]) =>
    !a || !b || a.length !== b.length || a.some((v, k) => !Object.is(v, b[k]));
  return {
    r,
    authFetch: vi.fn(),
    useState<T>(init: T) {
      const s = slot();
      if (!s.has) {
        s.value = init;
        s.has = true;
      }
      return [s.value as T, (v: T) => void (s.value = v)] as const;
    },
    useCallback<T>(fn: T, deps: unknown[]) {
      const s = slot();
      if (changed(s.deps, deps)) {
        s.value = fn;
        s.deps = deps;
      }
      return s.value as T;
    },
    useEffect(fn: () => unknown, deps: unknown[]) {
      const s = slot();
      if (!changed(s.deps, deps)) return;
      s.deps = deps;
      r.queue.push(() => {
        if (typeof s.cleanup === 'function') (s.cleanup as () => void)();
        s.cleanup = fn();
      });
    },
  };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()), useEffect: h.useEffect, useState: h.useState, useCallback: h.useCallback,
}));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import type { Conversation } from '@/types';
import { leavesList, useThreadSpam } from './use-thread-spam';

const ID = '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
// Called outside a component on purpose: the stand-in above plays React's part.
const runHook = useThreadSpam;
const patch = vi.fn();
let features = { spam: true, whatsapp_block: false };
function render(over: Partial<Conversation> = {}) {
  h.r.index = 0;
  const out = runHook({ id: ID, channel: 'whatsapp', ...over } as Conversation, features, patch);
  h.r.queue.splice(0).forEach((run) => run());
  return out;
}
const reply = (body: unknown, status = 200) => h.authFetch.mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
const flush = () => vi.advanceTimersByTimeAsync(0);
const requests = () => h.authFetch.mock.calls.map(([url, init]) => [init?.method ?? 'GET', url, init?.body ? JSON.parse(init.body as string) : null]);

beforeEach(() => {
  vi.useFakeTimers();
  h.r.slots.length = 0;
  h.r.queue.length = 0;
  for (const fn of [h.authFetch, patch, toast.success, toast.error]) fn.mockReset();
  features = { spam: true, whatsapp_block: false };
});
afterEach(() => {
  h.r.slots.forEach((s) => typeof s.cleanup === 'function' && (s.cleanup as () => void)());
  vi.useRealTimers();
});

describe('Mark as spam and Not spam', () => {
  it('marks the chat and tells the page, once however often it is clicked', async () => {
    reply({ spam: true, reason: 'manual' });
    render().mark(true);
    render().mark(true);
    await flush();
    expect(requests()).toEqual([['POST', '/api/inbox/spam', { conversation_id: ID, action: 'mark' }]]);
    expect(patch).toHaveBeenCalledExactlyOnceWith(ID, { spam_at: expect.any(String), spam_reason: 'manual', unread_count: 0 });
    expect(toast.success).toHaveBeenCalledWith('marked');
    expect(render().busy).toBe(false);
  });
  it.each([[{}, {}], [{ reopened: true }, { status: 'open' }]])('takes it out of Spam (%j)', async (answer, also) => {
    reply({ spam: false, reason: null, ...answer });
    render({ spam_at: 'x' }).mark(false);
    await flush();
    expect(requests()[0][2]).toEqual({ conversation_id: ID, action: 'unmark' });
    expect(patch).toHaveBeenCalledExactlyOnceWith(ID, { spam_at: null, spam_reason: null, ...also });
    expect(toast.success).toHaveBeenCalledWith('cleared');
  });
  it('changes nothing on the page when the request is refused', async () => {
    reply({}, 404);
    render().mark(true);
    await flush();
    expect(patch).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('actionFailed');
  });
  it('moves the chat out of the list it was in', () => {
    expect([leavesList(true, null), leavesList(true, 'open'), leavesList(false, 'spam')]).toEqual([true, true, true]);
    expect([leavesList(true, 'spam'), leavesList(false, 'open'), leavesList(false, null)]).toEqual([false, false, false]);
  });
});

describe('Block on WhatsApp', () => {
  beforeEach(() => { features = { spam: false, whatsapp_block: true }; });
  it('asks for the result until it is known, then stops', async () => {
    reply({ state: 'none', error_code: null });
    render();
    await flush();
    reply({ state: 'blocking' }, 202);
    render().requestBlock('block');
    await flush();
    expect(requests()[1]).toEqual(['POST', '/api/inbox/whatsapp-block', { conversation_id: ID, action: 'block' }]);
    expect(render().block?.state).toBe('blocking');
    reply({ state: 'blocking', error_code: null });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(render().block?.state).toBe('blocking');
    reply({ state: 'blocked', error_code: null });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.authFetch).toHaveBeenCalledTimes(4);
    // Known now: the timer ends with one last read.
    reply({ state: 'blocked', error_code: null });
    expect(render().block?.state).toBe('blocked');
    await flush();
    render();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.authFetch).toHaveBeenCalledTimes(5);
  });
  it('says why a request was refused', async () => {
    reply({ state: 'none', error_code: null });
    render();
    await flush();
    reply({ code: 'window_closed' }, 409);
    render().requestBlock('block');
    await flush();
    expect(toast.error).toHaveBeenCalledWith('blockErrors.window_closed');
    expect(render().block?.state).toBe('none');
  });
});

it('asks for nothing with both switches off', async () => {
  features = { spam: false, whatsapp_block: false };
  render();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.authFetch).not.toHaveBeenCalled();
});
