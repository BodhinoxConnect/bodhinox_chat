import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));

type Module = typeof import('./presence-manual');
let mod: Module;
let doc: EventTarget & { visibilityState: string };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Answers /api/presence/away while the status route is 404, as with AGENT_STATUS_V2_ENABLED off. */
const awayOnly = (answer: () => Response | Promise<Response>) =>
  authFetch.mockImplementation(async (url: string) => (url === '/api/presence/status' ? json({ error: 'Not found' }, 404) : answer()));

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
    awayOnly(() => json({ away: true }));
    expect(mod.isManualAway()).toBe(false);
    expect(mod.isStatusV2Available()).toBe(false);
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
    awayOnly(() => json({ away: true }));
    await mod.refreshManualAway();
    awayOnly(() => { throw new Error('offline'); });
    await mod.refreshManualAway();
    expect(mod.isManualAway()).toBe(true);
    awayOnly(() => json({ away: 'no' }));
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

describe('available, busy, away (v3.0-d, while the server has the status route)', () => {
  it('reads the status, and saves both ways through the new route', async () => {
    authFetch.mockImplementation(async () => json({ status: 'busy', on_shift: false }));
    await mod.refreshManualAway();
    expect(authFetch).toHaveBeenCalledTimes(1);
    expect([mod.isStatusV2Available(), mod.isManualAway()]).toEqual([true, false]);
    authFetch.mockImplementation(async () => json({ status: 'away', on_shift: true }));
    expect(await mod.setManualAway(true)).toBe(true);
    const [url, init] = authFetch.mock.calls[1];
    expect([url, init.method, JSON.parse(init.body)]).toEqual(['/api/presence/status', 'PUT', { status: 'away' }]);
    expect(mod.isManualAway()).toBe(true);
  });

  it('a read that began before a save does not put the old status back', async () => {
    let answerRead!: (value: Response) => void;
    authFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { answerRead = resolve; }));
    const reading = mod.refreshManualAway();
    authFetch.mockImplementationOnce(async () => json({ status: 'away', on_shift: true }));
    await mod.setManualStatus('away');
    answerRead(json({ status: 'available', on_shift: true }));
    await reading;
    expect(mod.isManualAway()).toBe(true);
  });

  it('two refused saves at once go back to the stored status, not to the first unsaved one', async () => {
    const stored = async () => json({ status: 'available', on_shift: true });
    authFetch.mockImplementationOnce(stored);
    await mod.refreshManualAway();
    const refuse: (() => void)[] = [];
    authFetch.mockImplementation(() => new Promise<Response>((resolve) => { refuse.push(() => resolve(json({}, 429))); }));
    const saving = [mod.setManualStatus('away'), mod.setManualStatus('busy')];
    refuse.forEach((answer) => answer());
    expect(await Promise.all(saving)).toEqual([false, false]);
    expect(mod.isManualAway()).toBe(false);
    // A save that worked stays, also when the refusal of the later one is answered first.
    authFetch.mockImplementationOnce(async () => json({ status: 'away', on_shift: true })).mockImplementationOnce(async () => json({}, 429));
    expect(await Promise.all([mod.setManualStatus('away'), mod.setManualStatus('busy')])).toEqual([true, false]);
    expect(mod.isManualAway()).toBe(true);
  });

  it('keeps what it knows when the status route fails for another reason than 404', async () => {
    authFetch.mockImplementationOnce(async () => json({ status: 'away', on_shift: true }));
    await mod.refreshManualAway();
    authFetch.mockImplementationOnce(async () => json({}, 500));
    await mod.refreshManualAway();
    expect([mod.isStatusV2Available(), mod.isManualAway()]).toEqual([true, true]);
  });
});
