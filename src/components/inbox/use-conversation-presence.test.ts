// The presence hook with a small stateful stand-in for React's hooks (the unit suite has no DOM):
// state, refs and memoised callbacks keep their slot between renders and effects re-run only when
// their deps change, so the tests can re-render with another chat, resolve answers out of order and
// unmount, and check every request the hook makes.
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
    useRef<T>(init: T) {
      const s = slot();
      if (!s.has) {
        s.value = { current: init };
        s.has = true;
      }
      return s.value as { current: T };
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
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: h.useEffect,
  useState: h.useState,
  useRef: h.useRef,
  useCallback: h.useCallback,
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import { BEAT_MS, TYPING_FRESH_SECONDS, TYPING_PING_MS } from '@/lib/inbox/conversation-presence-shared';
import { useConversationPresence, type ConversationPresence } from './use-conversation-presence';

const A = '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const B = '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9';
const PRIYA = [{ name: 'Priya', typing: false }];

// Called outside a component on purpose: the stand-in above plays React's part.
const runHook = useConversationPresence;

type Props = { enabled: boolean; conversationId: string | null; canType: boolean };
function render(props: Props): ConversationPresence {
  h.r.index = 0;
  const out = runHook(props);
  h.r.queue.splice(0).forEach((run) => run());
  return out;
}
function unmount() {
  h.r.slots.forEach((s) => typeof s.cleanup === 'function' && (s.cleanup as () => void)());
  h.r.slots.length = 0;
}
const on = (conversationId: string | null, canType = true): Props => ({ enabled: true, conversationId, canType });
const ok = (body: unknown = { others: [], busy: [] }) => new Response(JSON.stringify(body), { status: 200 });
const status = (code: number) => new Response('{}', { status: code });
const bodies = () => h.authFetch.mock.calls.map((c) => JSON.parse(c[1].body as string) as { conversation_id: string | null; state: string });
const flush = () => vi.advanceTimersByTimeAsync(0);
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((res) => (resolve = res));
  return { promise, resolve };
}
let visibility: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  h.r.slots.length = 0;
  h.r.queue.length = 0;
  h.authFetch.mockReset();
  h.authFetch.mockImplementation(() => Promise.resolve(ok()));
  visibility = undefined;
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: vi.fn((_: string, fn: () => void) => (visibility = fn)),
    removeEventListener: vi.fn(),
  });
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useConversationPresence', () => {
  it('does nothing at all while the switch is off', async () => {
    const presence = render({ enabled: false, conversationId: A, canType: true });
    presence.notifyTyping();
    presence.stopTyping();
    await vi.advanceTimersByTimeAsync(60_000);
    unmount();
    expect(h.authFetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(presence.others).toEqual([]);
    expect(presence.busy.size).toBe(0);
  });

  it('beats at once and then every BEAT_MS, applies the answer, and says it left on unmount', async () => {
    h.authFetch.mockImplementation(() => Promise.resolve(ok({ others: PRIYA, busy: [A, B] })));
    render(on(A));
    expect(bodies()).toEqual([{ conversation_id: A, state: 'viewing' }]);
    await flush();
    const after = render(on(A));
    expect(after.others).toEqual(PRIYA);
    expect([...after.busy]).toEqual([A, B]);
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    expect(h.authFetch).toHaveBeenCalledTimes(2);
    unmount();
    await flush();
    expect(bodies()[2]).toEqual({ conversation_id: A, state: 'left' });
    expect(h.authFetch.mock.calls[2][1].keepalive).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('beats with no chat open for the busy list only, and never pings typing or leaves then', async () => {
    const presence = render(on(null));
    presence.notifyTyping();
    presence.stopTyping();
    unmount();
    await flush();
    expect(bodies()).toEqual([{ conversation_id: null, state: 'viewing' }]);
  });

  it('skips beats while the tab is hidden and beats at once when it becomes visible', async () => {
    const doc = document as unknown as { hidden: boolean };
    doc.hidden = true;
    render(on(A));
    await vi.advanceTimersByTimeAsync(BEAT_MS * 3);
    expect(h.authFetch).not.toHaveBeenCalled();
    doc.hidden = false;
    visibility?.();
    expect(bodies()).toEqual([{ conversation_id: A, state: 'viewing' }]);
  });

  it('ignores an answer for the previous chat after switching chats', async () => {
    const first = deferred();
    h.authFetch.mockImplementationOnce(() => first.promise);
    render(on(A));
    render(on(B)); // leaves A, beats B
    await flush();
    first.resolve(ok({ others: PRIYA, busy: [A] }));
    await flush();
    const now = render(on(B));
    expect(now.others).toEqual([]);
    expect(now.busy.size).toBe(0);
    // 'left' for A waited for A's pending beat, so it cannot be overtaken by it.
    const states = bodies().map((b) => `${b.conversation_id === A ? 'A' : 'B'}:${b.state}`);
    expect(states).toEqual(['A:viewing', 'B:viewing', 'A:left']);
  });

  it('a 404 for a chat drops that chat only: busy keeps updating, another chat beats again', async () => {
    h.authFetch.mockImplementationOnce(() => Promise.resolve(status(404)));
    h.authFetch.mockImplementation(() => Promise.resolve(ok({ others: [], busy: [B] })));
    render(on(A));
    await flush();
    // Fell back to a beat with no chat at once, and the busy list still arrives.
    expect(bodies()[1]).toEqual({ conversation_id: null, state: 'viewing' });
    const p = render(on(A));
    expect(p.others).toEqual([]);
    expect([...p.busy]).toEqual([B]);
    p.notifyTyping();
    p.stopTyping();
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    expect(bodies().slice(2)).toEqual([{ conversation_id: null, state: 'viewing' }]);
    render(on(B));
    await flush();
    // No 'left' for the dead chat; the new chat beats normally.
    expect(bodies().slice(3)).toEqual([{ conversation_id: B, state: 'viewing' }]);
    render(on(B)).notifyTyping();
    expect(bodies().at(-1)).toEqual({ conversation_id: B, state: 'typing' });
  });

  it('a 404 on a beat with no chat (switch off) stops the hook for the mount', async () => {
    h.authFetch.mockImplementation(() => Promise.resolve(status(404)));
    render(on(null));
    await flush();
    await vi.advanceTimersByTimeAsync(BEAT_MS * 3);
    render(on(A)).notifyTyping();
    unmount();
    await flush();
    expect(bodies()).toEqual([{ conversation_id: null, state: 'viewing' }]);
  });

  it('a 404 for a chat followed by a 404 with no chat stops the hook', async () => {
    h.authFetch.mockImplementation(() => Promise.resolve(status(404)));
    render(on(A));
    await flush();
    await vi.advanceTimersByTimeAsync(BEAT_MS * 2);
    expect(bodies()).toEqual([
      { conversation_id: A, state: 'viewing' },
      { conversation_id: null, state: 'viewing' },
    ]);
  });

  it('clears others and busy on a server error or a network failure, then tries again', async () => {
    h.authFetch.mockImplementationOnce(() => Promise.resolve(ok({ others: PRIYA, busy: [A] })));
    render(on(A));
    await flush();
    expect(render(on(A)).others).toEqual(PRIYA);
    h.authFetch.mockImplementationOnce(() => Promise.resolve(status(500)));
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    let p = render(on(A));
    expect(p.others).toEqual([]);
    expect(p.busy.size).toBe(0);
    h.authFetch.mockImplementationOnce(() => Promise.resolve(ok({ others: PRIYA, busy: [A] })));
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    expect(render(on(A)).others).toEqual(PRIYA);
    h.authFetch.mockImplementationOnce(() => Promise.reject(new TypeError('offline')));
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    p = render(on(A));
    expect(p.others).toEqual([]);
    expect(p.busy.size).toBe(0);
  });

  it('pings typing at most once per throttle window, and never for a viewer', async () => {
    const agent = render(on(A));
    h.authFetch.mockClear();
    agent.notifyTyping();
    agent.notifyTyping();
    expect(bodies()).toEqual([{ conversation_id: A, state: 'typing' }]);
    await vi.advanceTimersByTimeAsync(TYPING_PING_MS);
    agent.notifyTyping();
    expect(bodies().filter((b) => b.state === 'typing')).toHaveLength(2);
    unmount();
    h.authFetch.mockClear();
    const viewer = render(on(A, false));
    h.authFetch.mockClear();
    viewer.notifyTyping();
    expect(h.authFetch).not.toHaveBeenCalled();
  });

  it('sends stopped only while its typing mark is still fresh', async () => {
    const p = render(on(A));
    h.authFetch.mockClear();
    p.stopTyping(); // never typed
    expect(h.authFetch).not.toHaveBeenCalled();
    p.notifyTyping();
    p.stopTyping();
    expect(bodies().map((b) => b.state)).toEqual(['typing', 'stopped']);
    h.authFetch.mockClear();
    await vi.advanceTimersByTimeAsync(TYPING_PING_MS);
    p.notifyTyping();
    await vi.advanceTimersByTimeAsync(TYPING_FRESH_SECONDS * 1000 + 1);
    h.authFetch.mockClear();
    p.stopTyping();
    expect(h.authFetch).not.toHaveBeenCalled();
  });
});
