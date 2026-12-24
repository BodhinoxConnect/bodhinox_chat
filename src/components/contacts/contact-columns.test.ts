import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.fn();
vi.mock('@/lib/auth/client', () => ({ authFetch: (...args: unknown[]) => authFetch(...args) }));

import {
  DEFAULT_CONTACT_COLUMNS,
  currentContactColumns,
  loadContactColumns,
  resetContactColumnsForTest,
  saveContactColumn,
  toggleContactColumn,
  visibleContactColumns,
} from './contact-columns';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const shown = () => [...currentContactColumns()];

beforeEach(() => {
  resetContactColumnsForTest();
  authFetch.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('contact columns', () => {
  it('shows the defaults until the member has chosen, and keeps only known ids in table order', () => {
    expect([...visibleContactColumns(null)]).toEqual([...DEFAULT_CONTACT_COLUMNS]);
    expect([...visibleContactColumns('email')]).toEqual([...DEFAULT_CONTACT_COLUMNS]);
    expect([...visibleContactColumns(['created', 'nope', 'email'])]).toEqual(['email', 'created']);
    expect([...visibleContactColumns([])]).toEqual([]);
  });

  it('turns one column on or off and keeps table order', () => {
    const now = new Set(['tags', 'owner'] as const);
    expect(toggleContactColumn(now, 'channels', true)).toEqual(['channels', 'tags', 'owner']);
    expect(toggleContactColumn(now, 'tags', false)).toEqual(['owner']);
  });

  it('reads the saved choice from the server, not the browser', async () => {
    authFetch.mockResolvedValueOnce(json({ columns: ['email', 'company'] }));
    await loadContactColumns();
    expect(authFetch).toHaveBeenCalledWith('/api/account/preferences/contacts-columns');
    expect(shown()).toEqual(['email', 'company']);
  });

  it('keeps the defaults when the read fails', async () => {
    authFetch.mockResolvedValueOnce(json({ error: 'nope' }, 500));
    await loadContactColumns();
    expect(shown()).toEqual([...DEFAULT_CONTACT_COLUMNS]);
    authFetch.mockRejectedValueOnce(new Error('offline'));
    await loadContactColumns();
    expect(shown()).toEqual([...DEFAULT_CONTACT_COLUMNS]);
  });

  it('saves the whole choice with PUT and shows it at once', async () => {
    let resolve!: (r: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolve = r)));
    const saving = saveContactColumn('email', true);
    expect(shown()).toContain('email');
    const [url, init] = authFetch.mock.calls[0];
    expect(url).toBe('/api/account/preferences/contacts-columns');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ columns: [...DEFAULT_CONTACT_COLUMNS, 'email'] });
    resolve(json({ columns: ['channels', 'email'] }));
    expect(await saving).toBe(true);
    // The server's answer is what stays.
    expect(shown()).toEqual(['channels', 'email']);
  });

  it('puts the previous columns back when the save is refused', async () => {
    authFetch.mockResolvedValueOnce(json({ error: 'invalid_columns' }, 400));
    expect(await saveContactColumn('tags', false)).toBe(false);
    expect(shown()).toEqual([...DEFAULT_CONTACT_COLUMNS]);
  });

  it('never lets a slow first read undo a change the member just made', async () => {
    let resolveRead!: (r: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolveRead = r)));
    const reading = loadContactColumns();
    authFetch.mockResolvedValueOnce(json({ columns: ['channels', 'tags', 'owner', 'city', 'lastSeen', 'created'] }));
    await saveContactColumn('created', true);
    resolveRead(json({ columns: ['email'] }));
    await reading;
    expect(shown()).toContain('created');
    expect(shown()).not.toEqual(['email']);
  });
});
