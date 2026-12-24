import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dropWaitingOneItem, forgetCheckout, isOneItem, markOneItem, readCheckout, rememberCheckout } from './checkout-store';

const V1 = '0b8c3c3e-8a5e-4d6c-9a52-0f6f2b1d2e3f', V2 = '1c9d4d4f-9b6f-4e7d-8b63-1a7a3c2e3f40';
const A = 'a'.repeat(43), B = 'b'.repeat(43), LATER = '2999-01-01T00:00:00Z';

describe('the checkouts a browser remembers', () => {
  beforeEach(() => {
    const kept = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('forget only the one that ended', () => {
    rememberCheckout('s', A, LATER);
    forgetCheckout('s', B);
    expect(readCheckout('s')?.token).toBe(A);
    forgetCheckout('s', A);
    expect(readCheckout('s')).toBeNull();
  });

  it('know a "Buy now" checkout by its link, also after its item was taken out', () => {
    markOneItem('s', V1, `https://shop.example/s/s/checkout/${B}`);
    expect(isOneItem('s', B, [])).toBe(true);
    expect(isOneItem('s', A, [{ variantId: V1 }])).toBe(false);
  });

  it('know one ordered on WhatsApp by its single item, and never take the cart\'s own checkout for it', () => {
    rememberCheckout('s', A, LATER);
    markOneItem('s', V1, null);
    expect(isOneItem('s', A, [{ variantId: V1 }])).toBe(false);
    expect(isOneItem('s', B, [{ variantId: V1 }, { variantId: V2 }])).toBe(false);
    expect(isOneItem('s', B, [{ variantId: V1 }])).toBe(true);
    expect(isOneItem('s', B, [])).toBe(true);
  });

  it('stop waiting for a WhatsApp "Buy now" once an ordinary order is started, and keep one already opened', () => {
    markOneItem('s', V1, null);
    dropWaitingOneItem('s');
    expect(isOneItem('s', B, [{ variantId: V1 }])).toBe(false);
    markOneItem('s', V1, `https://shop.example/s/s/checkout/${B}`);
    dropWaitingOneItem('s');
    expect(isOneItem('s', B, [])).toBe(true);
  });

  it('are ordinary ones without a "Buy now"', () => {
    expect(isOneItem('s', A, [{ variantId: V1 }])).toBe(false);
  });
});
