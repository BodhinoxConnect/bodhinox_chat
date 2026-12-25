// The product view beacon (v1.4-b): one report per page after the dwell, one more when the cart fills, nothing for another shop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BROWSE_DWELL_MS, watchBrowse, watchCart } from './browse-beacon';
import { CART_EVENT } from './cart-store';

let items = 0;
let target: EventTarget;
let post: ReturnType<typeof vi.fn<(cart: boolean) => void>>;
const start = () => watchBrowse('shop', { post, hasCart: () => items > 0, target });
const cart = (count: number, handle = 'shop') => {
  items = count;
  target.dispatchEvent(new CustomEvent(CART_EVENT, { detail: handle }));
};

beforeEach(() => {
  vi.useFakeTimers();
  items = 0;
  target = new EventTarget();
  post = vi.fn<(cart: boolean) => void>();
});
afterEach(() => vi.useRealTimers());

describe('browse beacon', () => {
  it('reports once after the dwell, then once more when the cart first fills', () => {
    start();
    vi.advanceTimersByTime(BROWSE_DWELL_MS - 1);
    expect(post).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(post.mock.calls).toEqual([[false]]);
    cart(0);
    cart(1);
    cart(2);
    expect(post.mock.calls).toEqual([[false], [true]]);
  });

  it('reports at once, and only once, when the cart fills before the dwell or was already full', () => {
    start();
    cart(1);
    vi.advanceTimersByTime(60_000);
    expect(post.mock.calls).toEqual([[true]]);
    start();
    vi.advanceTimersByTime(60_000);
    cart(3);
    expect(post.mock.calls).toEqual([[true], [true]]);
  });

  it('ignores another shop\'s cart, and stops when the page is left', () => {
    const stop = start();
    cart(1, 'another');
    expect(post).not.toHaveBeenCalled();
    stop();
    cart(1);
    vi.advanceTimersByTime(60_000);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('cart watcher', () => {
  it('reports a filled cart once, tries again after a failure, and ignores another shop and an empty cart', async () => {
    const send = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const stop = watchCart('shop', { post: send, hasCart: () => items > 0, target });
    cart(1, 'another');
    cart(0);
    expect(send).not.toHaveBeenCalled();
    for (const count of [1, 2, 3]) {
      cart(count);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(send).toHaveBeenCalledTimes(2);
    stop();
    const again = watchCart('shop', { post: send, hasCart: () => items > 0, target });
    again();
    cart(4);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
