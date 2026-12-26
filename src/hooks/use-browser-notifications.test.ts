// The desktop alert and message sound hook (v3.0-g). React's hooks are a small stand-in, as in
// use-conversation-presence.test.ts: the unit suite has no DOM. Effects run once per render call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cleanups: [] as (() => void)[],
  insert: null as null | ((payload: { new: unknown }) => void),
  channel: vi.fn(),
  removeChannel: vi.fn(),
  play: vi.fn(() => true),
  canPlay: vi.fn(() => true),
  unlock: vi.fn(),
  quiet: vi.fn(() => false),
  mutedKey: null as string | null,
  loadMuted: vi.fn(async () => {}),
  mutedNow: vi.fn((): boolean | Promise<boolean> => false),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffect: (fn: () => unknown) => { const out = fn(); if (typeof out === 'function') h.cleanups.push(out as () => void); },
  useRef: (current: unknown) => ({ current }),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/data/client', () => ({
  createClient: () => {
    const row = { select: () => row, eq: () => row, maybeSingle: async () => ({ data: { contact: { name: 'Asha' } } }) };
    const channel = { on: (_t: string, _f: unknown, fn: (p: { new: unknown }) => void) => { h.insert = fn; return channel; }, subscribe: () => channel };
    h.channel.mockImplementation(() => channel);
    return { from: () => row, channel: h.channel, removeChannel: h.removeChannel };
  },
}));
vi.mock('@/lib/notifications/quiet-hours-store', () => ({ isQuietNow: h.quiet }));
vi.mock('@/lib/notifications/message-sound-store', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/message-sound-store')>()),
  playMessageSound: h.play, canPlayMessageSound: h.canPlay, unlockMessageSound: h.unlock,
}));

vi.mock('@/components/inbox/chat-tools/muted-chats', () => ({ useMutedKey: () => h.mutedKey, loadMuted: h.loadMuted, mutedNow: h.mutedNow }));

import { BROWSER_NOTIFY_STORAGE_KEY } from '@/lib/notifications/browser-notify';
import { setMessageSound } from '@/lib/notifications/message-sound-store';
import { useBrowserNotifications } from './use-browser-notifications';

// Called outside a component on purpose: the stand-in above plays React's part.
const mount = useBrowserNotifications;
const shown = vi.fn();
class FakeNotification {
  static permission = 'granted';
  constructor(title: string) { shown(title); }
}
let store: Map<string, string>;
let page: { addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn>; location: { pathname: string; search: string } };
let n = 0;
let now = 5_000_000;
const message = (over: object = {}) => ({ id: `m${++n}`, conversation_id: 'c1', sender_type: 'customer', content_type: 'text', content_text: 'hi', ...over });
const arrive = (over?: object) => h.insert!({ new: message(over) });

beforeEach(() => {
  vi.useFakeTimers();
  // Each test starts well after the last sound of the one before.
  vi.setSystemTime(now += 60_000);
  h.insert = null;
  h.cleanups = [];
  h.quiet.mockReturnValue(false);
  h.canPlay.mockReturnValue(true);
  h.mutedKey = null;
  FakeNotification.permission = 'granted';
  store = new Map();
  page = Object.assign({
    addEventListener: vi.fn(), removeEventListener: vi.fn(), Notification: FakeNotification, location: { pathname: '/contacts', search: '' },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
  });
  vi.stubGlobal('window', page);
  vi.stubGlobal('Notification', FakeNotification);
  // No Web Locks (Node has them): the stamp alone, at once. The lock is tested in browser-notify.test.ts.
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('document', { visibilityState: 'visible' });
});
afterEach(() => {
  setMessageSound(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('message sound', () => {
  it('plays once for a burst and again after 3 seconds, without desktop alerts', () => {
    setMessageSound({ enabled: true, volume: 40 });
    mount();
    arrive(); arrive(); arrive();
    expect(h.play.mock.calls).toEqual([[40]]);
    vi.advanceTimersByTime(3_000);
    arrive();
    expect(h.play).toHaveBeenCalledTimes(2);
    expect(shown).not.toHaveBeenCalled();
  });

  it('stays silent for our own messages, a replay, the open chat and quiet hours', () => {
    setMessageSound({ enabled: true, volume: 40 });
    mount();
    arrive({ sender_type: 'agent' });
    page.location = { pathname: '/inbox', search: '?c=c1' };
    arrive({ id: 'open' });
    page.location = { pathname: '/contacts', search: '' };
    arrive({ id: 'open' });
    h.quiet.mockReturnValue(true);
    arrive();
    expect(h.play).not.toHaveBeenCalled();
    h.quiet.mockReturnValue(false);
    arrive();
    expect(h.play).toHaveBeenCalledTimes(1);
  });

  it('does not take the shared slot in a tab that cannot be heard', () => {
    setMessageSound({ enabled: true, volume: 40 });
    mount();
    h.canPlay.mockReturnValue(false);
    arrive();
    expect(h.play).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('unlocks sound at every use of the page, not only the first, and cleans up', () => {
    setMessageSound({ enabled: true, volume: 40 });
    mount();
    expect(page.addEventListener.mock.calls.map((c) => [c[0], c[2]])).toEqual(
      ['pointerdown', 'pointerup', 'keydown'].map((type) => [type, undefined]));
    h.cleanups.forEach((fn) => fn());
    expect(page.removeEventListener.mock.calls.map((c) => c[0])).toEqual(['pointerdown', 'pointerup', 'keydown']);
    expect(h.removeChannel).toHaveBeenCalledTimes(1);
  });
});

describe('muted chats (A01)', () => {
  const start = () => {
    setMessageSound({ enabled: true, volume: 40 });
    store.set(BROWSER_NOTIFY_STORAGE_KEY, '1');
    mount();
  };
  it('keeps the sound and the desktop alert back, and only for the muted chat', async () => {
    h.mutedKey = 'a:u';
    h.mutedNow.mockImplementation(((_key: string, id: string) => id === 'c1') as never);
    start();
    expect(h.loadMuted).toHaveBeenCalledWith('a:u');
    arrive();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.play).not.toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();
    arrive({ conversation_id: 'c2' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.play).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledTimes(1);
  });
  it('waits for the list when it is not known, then alerts or stays silent', async () => {
    h.mutedKey = 'a:u';
    h.mutedNow.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    start();
    arrive();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.play).not.toHaveBeenCalled();
    arrive();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.play).toHaveBeenCalledTimes(1);
  });
  it('asks for nothing while the chat tools are off', () => {
    start();
    arrive();
    expect(h.play).toHaveBeenCalledTimes(1);
    expect(h.loadMuted).not.toHaveBeenCalled();
    expect(h.mutedNow).not.toHaveBeenCalled();
  });
});

describe('with the switch off (nothing loaded)', () => {
  it('opens no channel while desktop alerts are off', () => {
    mount();
    expect(h.channel).not.toHaveBeenCalled();
    expect(page.addEventListener).not.toHaveBeenCalled();
  });

  it('opens no channel in a browser without notifications, as before', () => {
    store.set(BROWSER_NOTIFY_STORAGE_KEY, '1');
    delete (page as { Notification?: unknown }).Notification;
    mount();
    expect(h.channel).not.toHaveBeenCalled();
  });

  it('shows the desktop alert without a sound, and nothing once permission is gone', async () => {
    store.set(BROWSER_NOTIFY_STORAGE_KEY, '1');
    mount();
    expect(page.addEventListener).not.toHaveBeenCalled();
    arrive();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown.mock.calls).toEqual([['Asha']]);
    expect(h.play).not.toHaveBeenCalled();
    FakeNotification.permission = 'denied';
    arrive();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toHaveBeenCalledTimes(1);
  });
});
