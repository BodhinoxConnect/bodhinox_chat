import { beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.fn();
vi.mock('@/lib/auth/client', () => ({ authFetch: (...args: unknown[]) => authFetch(...args) }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({}) }));

const {
  PIN_LIMIT, changePin, loadPins, parsePinsResponse, pinsKey, pinsSnapshot, resetPinnedChatsForTests, togglePin,
} = await import('./pinned-chats');

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const key = pinsKey('acc', 'me');

beforeEach(() => {
  resetPinnedChatsForTests();
  authFetch.mockReset();
});

describe('togglePin', () => {
  it('puts a new pin first, unpins, and refuses past the limit', () => {
    expect(togglePin([id(1)], id(2), true)).toEqual([id(2), id(1)]);
    expect(togglePin([id(1), id(2)], id(1).toUpperCase(), true)).toEqual([id(1), id(2)]);
    expect(togglePin([id(1), id(2)], id(1), false)).toEqual([id(2)]);
    const full = Array.from({ length: PIN_LIMIT }, (_, i) => id(i));
    expect(togglePin(full, id(99), true)).toBeNull();
    // Re-pinning one already pinned at the limit is not a new pin.
    expect(togglePin(full, id(3), true)).toHaveLength(PIN_LIMIT);
  });
});

describe('parsePinsResponse', () => {
  it('keeps the server order and drops malformed entries', () => {
    expect(parsePinsResponse({ pins: [{ conversation_id: id(2).toUpperCase(), pinned_at: 'x' }, { conversation_id: 7 }, null, { conversation_id: id(1) }] }))
      .toEqual([id(2), id(1)]);
    expect(parsePinsResponse(null)).toEqual([]);
    expect(parsePinsResponse({ pins: 'nope' })).toEqual([]);
  });
});

describe('server-backed pins', () => {
  it('reads the list from GET /api/inbox/pins, joining a read in flight', async () => {
    authFetch.mockResolvedValue(json(200, { pins: [{ conversation_id: id(1), pinned_at: '2026-12-07T00:00:00Z' }] }));
    await Promise.all([loadPins(key), loadPins(key)]);
    expect(authFetch).toHaveBeenCalledTimes(1);
    expect(authFetch.mock.calls[0][0]).toBe('/api/inbox/pins');
    expect(pinsSnapshot(key)).toEqual([id(1)]);
    expect(pinsSnapshot(pinsKey('acc', 'someone-else'))).toEqual([]);
  });

  it('pins with PUT and unpins with DELETE on the conversation', async () => {
    authFetch.mockResolvedValueOnce(json(200, { pins: [] }));
    await loadPins(key);
    authFetch.mockResolvedValueOnce(json(200, { ok: true }));
    expect(await changePin(key, id(5), true)).toBe('ok');
    expect(authFetch).toHaveBeenLastCalledWith(`/api/conversations/${id(5)}/pin`, { method: 'PUT' });
    expect(pinsSnapshot(key)).toEqual([id(5)]);
    authFetch.mockResolvedValueOnce(json(200, { ok: true }));
    expect(await changePin(key, id(5), false)).toBe('ok');
    expect(authFetch).toHaveBeenLastCalledWith(`/api/conversations/${id(5)}/pin`, { method: 'DELETE' });
    expect(pinsSnapshot(key)).toEqual([]);
  });

  it('undoes a pin the server refuses at the limit, and reports it as the limit', async () => {
    authFetch.mockResolvedValueOnce(json(200, { pins: [{ conversation_id: id(1) }] }));
    await loadPins(key);
    authFetch.mockResolvedValueOnce(json(409, { error: 'pin_limit' }));
    authFetch.mockResolvedValueOnce(json(200, { pins: [{ conversation_id: id(1) }] }));
    expect(await changePin(key, id(2), true)).toBe('limit');
    expect(pinsSnapshot(key)).toEqual([id(1)]);
  });

  it('refuses an eleventh pin without calling the server', async () => {
    authFetch.mockResolvedValueOnce(json(200, { pins: Array.from({ length: PIN_LIMIT }, (_, i) => ({ conversation_id: id(i) })) }));
    await loadPins(key);
    authFetch.mockClear();
    expect(await changePin(key, id(50), true)).toBe('limit');
    expect(authFetch).not.toHaveBeenCalled();
  });

  it('undoes an unpin when the request fails', async () => {
    authFetch.mockResolvedValueOnce(json(200, { pins: [{ conversation_id: id(1) }] }));
    await loadPins(key);
    authFetch.mockRejectedValueOnce(new Error('offline'));
    authFetch.mockResolvedValueOnce(json(200, { pins: [{ conversation_id: id(1) }] }));
    expect(await changePin(key, id(1), false)).toBe('error');
    expect(pinsSnapshot(key)).toEqual([id(1)]);
  });
});
