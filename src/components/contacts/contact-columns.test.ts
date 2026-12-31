import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.fn();
vi.mock('@/lib/auth/client', () => ({ authFetch: (...args: unknown[]) => authFetch(...args) }));

import {
  askContactTools,
  currentContactArchive,
  currentContactBulkSequence,
  DEFAULT_CONTACT_COLUMNS,
  contactOrderReady,
  currentContactColumns,
  currentContactOrder,
  currentContactTools,
  loadContactColumns,
  rememberContactOrder,
  resetContactColumnsForTest,
  saveContactColumn,
  storedContactOrder,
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

it('offers archiving and many into a sequence only while the server says so (A07, 152 and 172)', async () => {
  const learned = async (body: object) => {
    authFetch.mockResolvedValueOnce(json({ columns: null, ...body }));
    await loadContactColumns();
    return [currentContactArchive(), currentContactBulkSequence()];
  };
  expect([currentContactArchive(), currentContactBulkSequence()]).toEqual([false, false]);
  expect(await learned({ contact_archive: true })).toEqual([true, false]);
  expect(await learned({ contact_bulk_sequence: true })).toEqual([false, true]);
  expect(await learned({ contact_archive: 'true', contact_bulk_sequence: 1 })).toEqual([false, false]);
});

describe('the remembered sort (A07, 176)', () => {
  const box = new Map<string, string>();
  const kept = () => box.get('contacts.sort.v1');
  beforeEach(() => {
    box.clear();
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => box.set(k, v) } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reads back only a known sort', () => {
    expect(storedContactOrder('{"key":"name","dir":"asc"}')).toEqual({ key: 'name', dir: 'asc' });
    for (const raw of [null, '', 'name', '{"key":"phone","dir":"asc"}', '{"key":"name","dir":"up"}', '[]', '1']) expect(storedContactOrder(raw), String(raw)).toBeNull();
  });

  it('waits for the switch only when there is a sort to read, then starts with it', async () => {
    expect(contactOrderReady()).toBe(true);
    box.set('contacts.sort.v1', '{"key":"city","dir":"desc"}');
    expect(contactOrderReady()).toBe(false);
    authFetch.mockResolvedValueOnce(json({ columns: null, contact_tools: true }));
    await loadContactColumns();
    expect([contactOrderReady(), currentContactTools(), currentContactOrder()]).toEqual([true, true, { key: 'city', dir: 'desc' }]);
    // Read again with the same sort: the same object, so the table is not read twice.
    const first = currentContactOrder();
    authFetch.mockResolvedValueOnce(json({ columns: null, contact_tools: true }));
    await loadContactColumns();
    expect(currentContactOrder()).toBe(first);
  });

  it('neither uses nor writes it while the switch is off, or when the answer never came', async () => {
    box.set('contacts.sort.v1', '{"key":"city","dir":"desc"}');
    for (const answer of [() => Promise.resolve(json({ columns: null })), () => Promise.reject(new Error('offline'))]) {
      resetContactColumnsForTest();
      authFetch.mockImplementationOnce(answer);
      await loadContactColumns();
      rememberContactOrder({ key: 'name', dir: 'asc' });
      expect([contactOrderReady(), currentContactTools(), currentContactOrder()]).toEqual([true, false, null]);
      expect(kept()).toBe('{"key":"city","dir":"desc"}');
    }
  });

  it('asks for the switch once on a page without the table, and not after the table has learned it', async () => {
    authFetch.mockResolvedValue(json({ columns: null, contact_tools: true }));
    authFetch.mockClear();
    expect(await Promise.all([askContactTools(), askContactTools()])).toEqual([true, true]);
    expect(await askContactTools()).toBe(true);
    expect(authFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps what the member picks', async () => {
    authFetch.mockResolvedValueOnce(json({ columns: null, contact_tools: true }));
    await loadContactColumns();
    rememberContactOrder({ key: 'name', dir: 'asc' });
    expect(currentContactOrder()).toEqual({ key: 'name', dir: 'asc' });
    expect(storedContactOrder(kept() ?? null)).toEqual({ key: 'name', dir: 'asc' });
  });
});
