import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));

type Module = typeof import('./presence-manual');
let mod: Module;
let doc: EventTarget & { visibilityState: string };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(async () => {
  vi.resetModules();
  authFetch.mockReset();
  vi.stubGlobal('window', new EventTarget());
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', doc);
  mod = await import('./presence-manual');
});
afterEach(() => vi.unstubAllGlobals());

describe('the Away switch (saved per member on the server)', () => {
  it('starts available and reads the saved value from the server', async () => {
    authFetch.mockResolvedValue(json({ away: true }));
    expect(mod.isManualAway()).toBe(false);
    await mod.refreshManualAway();
    expect(authFetch).toHaveBeenCalledWith('/api/presence/away', { cache: 'no-store' });
    expect(mod.isManualAway()).toBe(true);
  });

  it('saves with PUT { away } only, and tells the heartbeat at once', async () => {
    authFetch.mockResolvedValue(json({ away: true }));
    const changed = vi.fn();
    window.addEventListener(mod.MANUAL_AWAY_EVENT, changed);
    expect(await mod.setManualAway(true)).toBe(true);
    const [url, init] = authFetch.mock.calls[0];
    expect(url).toBe('/api/presence/away');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ away: true });
    expect(mod.isManualAway()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('puts the old value back when the server refuses the save', async () => {
    authFetch.mockResolvedValue(json({ error: 'Slow down' }, 429));
    expect(await mod.setManualAway(true)).toBe(false);
    expect(mod.isManualAway()).toBe(false);
    authFetch.mockRejectedValue(new Error('offline'));
    expect(await mod.setManualAway(true)).toBe(false);
    expect(mod.isManualAway()).toBe(false);
  });

  it('keeps the last known value when the read fails, and ignores a malformed answer', async () => {
    authFetch.mockResolvedValueOnce(json({ away: true }));
    await mod.refreshManualAway();
    authFetch.mockRejectedValueOnce(new Error('offline'));
    await mod.refreshManualAway();
    expect(mod.isManualAway()).toBe(true);
    authFetch.mockResolvedValueOnce(json({ away: 'no' }));
    await mod.refreshManualAway();
    expect(mod.isManualAway()).toBe(true);
  });

  it('never keeps the switch in browser storage', async () => {
    const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
    Object.assign(window, { localStorage: storage });
    authFetch.mockResolvedValue(json({ away: true }));
    await mod.setManualAway(true);
    await mod.refreshManualAway();
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
