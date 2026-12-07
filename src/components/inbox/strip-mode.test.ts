import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.fn();
vi.mock('@/lib/auth/client', () => ({ authFetch: (...args: unknown[]) => authFetch(...args) }));

import { loadStripMode, resetStripModeForTest, saveStripMode, stripModeKey, stripModeSnapshot } from './strip-mode';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const A = stripModeKey('account-a', 'user-1');
const B = stripModeKey('account-b', 'user-1');

beforeEach(() => {
  resetStripModeForTest();
  authFetch.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('strip mode', () => {
  it('shows expiring until the member has chosen', () => {
    expect(stripModeSnapshot(A)).toBe('expiring');
    expect(stripModeSnapshot(null)).toBe('expiring');
  });

  it('reads the saved mode from the server, not the browser', async () => {
    authFetch.mockResolvedValueOnce(json({ mode: 'unread' }));
    await loadStripMode(A);
    expect(authFetch).toHaveBeenCalledWith('/api/account/preferences/inbox-strip', { cache: 'no-store' });
    expect(stripModeSnapshot(A)).toBe('unread');
  });

  it('keeps the default for an unknown, missing or unreadable answer', async () => {
    authFetch.mockResolvedValueOnce(json({ mode: 'everything' }));
    await loadStripMode(A);
    expect(stripModeSnapshot(A)).toBe('expiring');
    authFetch.mockResolvedValueOnce(json({ error: 'nope' }, 500));
    await loadStripMode(A);
    expect(stripModeSnapshot(A)).toBe('expiring');
    authFetch.mockRejectedValueOnce(new Error('offline'));
    await loadStripMode(A);
    expect(stripModeSnapshot(A)).toBe('expiring');
  });

  it('never shows one workspace’s mode in another', async () => {
    authFetch.mockResolvedValueOnce(json({ mode: 'mine' }));
    await loadStripMode(A);
    expect(stripModeSnapshot(B)).toBe('expiring');
    let resolve!: (r: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolve = r)));
    const reading = loadStripMode(B);
    // Before B's answer arrives, B shows the default, not A's choice.
    expect(stripModeSnapshot(B)).toBe('expiring');
    expect(stripModeSnapshot(A)).toBe('expiring');
    resolve(json({ mode: 'recent' }));
    await reading;
    expect(stripModeSnapshot(B)).toBe('recent');
  });

  it('saves with PUT and shows the change at once', async () => {
    let resolve!: (r: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolve = r)));
    const saving = saveStripMode(A, 'pinned');
    expect(stripModeSnapshot(A)).toBe('pinned');
    const [url, init] = authFetch.mock.calls[0];
    expect(url).toBe('/api/account/preferences/inbox-strip');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ mode: 'pinned' });
    resolve(json({ mode: 'pinned' }));
    expect(await saving).toBe(true);
    expect(stripModeSnapshot(A)).toBe('pinned');
  });

  it('puts the previous mode back when the save is refused or fails', async () => {
    authFetch.mockResolvedValueOnce(json({ mode: 'recent' }));
    await loadStripMode(A);
    authFetch.mockResolvedValueOnce(json({ error: 'invalid_mode' }, 400));
    expect(await saveStripMode(A, 'unread')).toBe(false);
    expect(stripModeSnapshot(A)).toBe('recent');
    authFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await saveStripMode(A, 'mine')).toBe(false);
    expect(stripModeSnapshot(A)).toBe('recent');
  });

  it('never lets a slow first read undo a change the member just made', async () => {
    let resolveRead!: (r: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolveRead = r)));
    const reading = loadStripMode(A);
    authFetch.mockResolvedValueOnce(json({ mode: 'unread' }));
    expect(await saveStripMode(A, 'unread')).toBe(true);
    resolveRead(json({ mode: 'recent' }));
    await reading;
    expect(stripModeSnapshot(A)).toBe('unread');
  });
});
