// The presence hook with a minimal stand-in for React's hooks (the unit suite has no DOM): effects
// are collected and run by hand, so the test can prove the switch-off path performs no request and
// starts no timer, and that the switch-on path beats at once and then every BEAT_MS.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  authFetch: vi.fn(),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (fn: () => void | (() => void)) => {
    h.effects.push(fn);
  },
  useState: <T,>(init: T) => [init, vi.fn()],
  useRef: <T,>(value: T) => ({ current: value }),
  useCallback: <T,>(fn: T) => fn,
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import { BEAT_MS } from '@/lib/inbox/conversation-presence-shared';
import { useConversationPresence } from './use-conversation-presence';

const ID = '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const runEffects = () => h.effects.splice(0).map((fn) => fn()).filter((c): c is () => void => typeof c === 'function');

beforeEach(() => {
  vi.useFakeTimers();
  h.effects.length = 0;
  h.authFetch.mockResolvedValue(new Response(JSON.stringify({ others: [], busy: [] }), { status: 200 }));
  vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useConversationPresence', () => {
  it('does nothing at all while the switch is off', async () => {
    const presence = useConversationPresence({ enabled: false, conversationId: ID, canType: true });
    const cleanups = runEffects();
    presence.notifyTyping();
    presence.stopTyping();
    await vi.advanceTimersByTimeAsync(60_000);
    cleanups.forEach((c) => c());
    expect(h.authFetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(presence.others).toEqual([]);
    expect(presence.busy.size).toBe(0);
  });

  it('beats at once and then every BEAT_MS while on, and says it left on cleanup', async () => {
    useConversationPresence({ enabled: true, conversationId: ID, canType: true });
    const cleanups = runEffects();
    expect(h.authFetch).toHaveBeenCalledTimes(1);
    const body = (call: number) => JSON.parse(h.authFetch.mock.calls[call][1].body as string);
    expect(body(0)).toEqual({ conversation_id: ID, state: 'viewing' });
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    expect(h.authFetch).toHaveBeenCalledTimes(2);
    cleanups.forEach((c) => c());
    expect(h.authFetch).toHaveBeenCalledTimes(3);
    expect(body(2)).toEqual({ conversation_id: ID, state: 'left' });
    expect(h.authFetch.mock.calls[2][1].keepalive).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('beats with no chat open for the busy list only, and never pings typing then', async () => {
    const presence = useConversationPresence({ enabled: true, conversationId: null, canType: true });
    const cleanups = runEffects();
    presence.notifyTyping();
    expect(h.authFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.authFetch.mock.calls[0][1].body as string)).toEqual({ conversation_id: null, state: 'viewing' });
    cleanups.forEach((c) => c());
    expect(h.authFetch).toHaveBeenCalledTimes(1);
  });

  it('skips beats while the tab is hidden', async () => {
    vi.stubGlobal('document', { hidden: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    useConversationPresence({ enabled: true, conversationId: ID, canType: true });
    const cleanups = runEffects();
    await vi.advanceTimersByTimeAsync(BEAT_MS * 3);
    expect(h.authFetch).not.toHaveBeenCalled();
    cleanups.forEach((c) => c());
  });

  it('pings typing at most once per throttle window, and never for a viewer', async () => {
    const agent = useConversationPresence({ enabled: true, conversationId: ID, canType: true });
    agent.notifyTyping();
    agent.notifyTyping();
    expect(h.authFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.authFetch.mock.calls[0][1].body as string).state).toBe('typing');
    h.authFetch.mockClear();
    const viewer = useConversationPresence({ enabled: true, conversationId: ID, canType: false });
    viewer.notifyTyping();
    expect(h.authFetch).not.toHaveBeenCalled();
  });
});
