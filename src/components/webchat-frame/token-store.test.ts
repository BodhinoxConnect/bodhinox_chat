// v1.2-w4: the visitor token and read marker stay in the frame's own storage, with a memory fallback.
import { describe, expect, it } from 'vitest';
import { createTokenStore } from './token-store';

const TOKEN = `wv_${'a'.repeat(43)}`;

describe('createTokenStore', () => {
  it('keeps the token and the read marker per widget, and clears only the token', () => {
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
    const store = createTokenStore('wk_one', storage);
    store.set(TOKEN);
    store.setReadAt('2027-01-01T00:00:00.000Z');
    expect(createTokenStore('wk_one', storage).get()).toBe(TOKEN);
    expect(createTokenStore('wk_one', storage).readAt()).toBe('2027-01-01T00:00:00.000Z');
    expect(createTokenStore('wk_two', storage).get()).toBeNull();
    store.clear();
    expect(store.get()).toBeNull();
    expect(store.readAt()).not.toBeNull();
    map.set('bnx_wc_wk_one', 'not a token');
    expect(store.get()).toBeNull();
  });

  it('works from memory when storage throws', () => {
    const fail = () => { throw new Error('blocked'); };
    const store = createTokenStore('wk_one', { getItem: fail, setItem: fail, removeItem: fail });
    store.set(TOKEN);
    expect(store.get()).toBe(TOKEN);
    store.setReadAt('x');
    expect(store.readAt()).toBeNull();
  });
});
