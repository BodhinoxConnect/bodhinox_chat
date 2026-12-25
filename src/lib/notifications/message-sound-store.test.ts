import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const start = vi.fn();
let state = 'running';
const resume = vi.fn(async () => undefined as void);
class FakeContext {
  currentTime = 1;
  destination = {};
  get state() { return state; }
  resume = resume;
  createGain = () => ({ gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() });
  createOscillator = () => ({ type: '', frequency: { value: 0 }, connect: vi.fn(), start, stop: vi.fn() });
}
// A fresh module per test: the context lives in the module.
const load = () => import('./message-sound-store');

beforeEach(() => {
  vi.resetModules();
  state = 'running';
  start.mockReset();
  resume.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('playMessageSound', () => {
  it('stays silent without an AudioContext', async () => {
    vi.stubGlobal('window', {});
    const store = await load();
    store.unlockMessageSound();
    expect(store.playMessageSound(70)).toBe(false);
  });

  it('stays silent before a click, while the context is suspended and at volume 0', async () => {
    vi.stubGlobal('window', { AudioContext: FakeContext });
    const store = await load();
    expect(store.playMessageSound(70)).toBe(false);
    state = 'suspended';
    store.unlockMessageSound();
    expect(store.canPlayMessageSound(70)).toBe(false);
    expect(store.playMessageSound(70)).toBe(false);
    state = 'running';
    expect(store.playMessageSound(0)).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it('plays two notes once unlocked, and never throws', async () => {
    vi.stubGlobal('window', { webkitAudioContext: FakeContext });
    const store = await load();
    store.unlockMessageSound();
    expect(store.playMessageSound(70)).toBe(true);
    expect(start).toHaveBeenCalledTimes(2);
    start.mockImplementation(() => { throw new Error('audio'); });
    expect(store.playMessageSound(70)).toBe(false);
  });
});

describe('unlockMessageSound', () => {
  it('settles once the browser lets the tab play, so Test is heard on the first press', async () => {
    vi.stubGlobal('window', { AudioContext: FakeContext });
    state = 'suspended';
    resume.mockImplementationOnce(async () => { await Promise.resolve(); state = 'running'; });
    const store = await load();
    const unlocked = store.unlockMessageSound();
    expect(store.playMessageSound(70)).toBe(false);
    await unlocked;
    expect(store.playMessageSound(70)).toBe(true);
  });

  it('never rejects, tries again at the next gesture, and resumes a context the phone suspended', async () => {
    vi.stubGlobal('window', { AudioContext: FakeContext });
    state = 'suspended';
    resume.mockRejectedValueOnce(new Error('blocked'));
    const store = await load();
    await expect(store.unlockMessageSound()).resolves.toBeUndefined();
    resume.mockImplementation(async () => { state = 'running'; });
    await store.unlockMessageSound();
    expect(store.canPlayMessageSound(70)).toBe(true);
    await store.unlockMessageSound();
    expect(resume).toHaveBeenCalledTimes(2);
    state = 'interrupted';
    expect(store.playMessageSound(70)).toBe(false);
    await store.unlockMessageSound();
    expect(resume).toHaveBeenCalledTimes(3);
    expect(store.playMessageSound(70)).toBe(true);
  });
});

describe('other tabs', () => {
  class FakeChannel {
    static open = new Set<FakeChannel>();
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor() { FakeChannel.open.add(this); }
    postMessage(data: unknown) { for (const other of FakeChannel.open) if (other !== this) other.onmessage?.({ data }); }
    close() { FakeChannel.open.delete(this); }
  }
  /** One tab: its own window and its own copy of the module. */
  const tab = async (accountId: string) => {
    vi.resetModules();
    const target = Object.assign(new EventTarget(), { BroadcastChannel: FakeChannel });
    vi.stubGlobal('window', target);
    const store = await load();
    const heard = vi.fn();
    target.addEventListener(store.MESSAGE_SOUND_EVENT, (event) => heard((event as CustomEvent).detail));
    return { store, heard, leave: store.connectMessageSoundTabs(accountId), use: () => vi.stubGlobal('window', target) };
  };

  it('hear a saved choice in the same workspace only, until they are closed', async () => {
    const other = await tab('a');
    const mine = await tab('a');
    const off = { enabled: false, volume: 40 };
    mine.store.publishMessageSound(off);
    // The fake delivers at once, into the window in use: this tab's own event and the other tab's one.
    expect(mine.heard.mock.calls).toEqual([[off], [off]]);
    other.leave();
    mine.store.publishMessageSound(off);
    expect(mine.heard).toHaveBeenCalledTimes(3);
    const elsewhere = await tab('b');
    mine.use();
    mine.store.publishMessageSound(off);
    expect(mine.heard).toHaveBeenCalledTimes(4);
    elsewhere.leave();
    mine.leave();
    expect(FakeChannel.open.size).toBe(0);
  });

  it('hear saved quiet hours too, as their own event', async () => {
    const other = await tab('a');
    const mine = await tab('a');
    const quiet = vi.fn();
    window.addEventListener('bodhinox:quiet-hours', (event) => quiet((event as CustomEvent).detail));
    const view = { enabled: true, start: '22:00', end: '07:00', time_zone: 'UTC', allow_mentions: true };
    mine.store.publishQuietHours(view);
    expect(quiet.mock.calls).toEqual([[view], [view]]);
    expect(mine.heard).not.toHaveBeenCalled();
    other.leave();
    mine.leave();
  });

  it('are left out in a browser without BroadcastChannel', async () => {
    vi.stubGlobal('window', new EventTarget());
    const store = await load();
    const leave = store.connectMessageSoundTabs('a');
    expect(() => { store.publishMessageSound({ enabled: true, volume: 10 }); leave(); }).not.toThrow();
  });
});

describe('the stored choice', () => {
  it('tells subscribers, and is off for null', async () => {
    const store = await load();
    const changed = vi.fn();
    const stop = store.subscribeMessageSound(changed);
    expect(store.messageSoundOn()).toBe(false);
    store.setMessageSound({ enabled: true, volume: 30 });
    expect(store.messageSoundOn()).toBe(true);
    expect(store.currentMessageSound()).toEqual({ enabled: true, volume: 30 });
    store.setMessageSound(null);
    expect(store.messageSoundOn()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    store.setMessageSound(null);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
