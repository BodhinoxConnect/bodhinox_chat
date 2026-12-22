import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const start = vi.fn();
let state = 'running';
class FakeContext {
  currentTime = 1;
  destination = {};
  get state() { return state; }
  resume = async () => undefined;
  createGain = () => ({ gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() });
  createOscillator = () => ({ type: '', frequency: { value: 0 }, connect: vi.fn(), start, stop: vi.fn() });
}
// A fresh module per test: the context lives in the module.
const load = () => import('./message-sound-store');

beforeEach(() => {
  vi.resetModules();
  state = 'running';
  start.mockReset();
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
