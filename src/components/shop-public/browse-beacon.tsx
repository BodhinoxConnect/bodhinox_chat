'use client';

import { useEffect } from 'react';
import { accountApiPath } from '@/lib/commerce/shop-customer-cookie';
import { CART_EVENT, readCart } from './cart-store';
import { shopPostJson } from './shop-post';

/** A page left sooner than this was not really looked at. */
export const BROWSE_DWELL_MS = 3_000;

/**
 * Report one product view: once after the dwell, or at once when something goes in the cart first; and once more the first time
 * the cart fills later. `post` gets whether the cart has something in it. Returns the clean-up.
 */
export function watchBrowse(handle: string, { post, hasCart, target }: {
  post: (cart: boolean) => void; hasCart: () => boolean; target: EventTarget;
}): () => void {
  let cartReported = false;
  const report = () => {
    clearTimeout(timer);
    cartReported = hasCart();
    post(cartReported);
  };
  const timer = setTimeout(report, BROWSE_DWELL_MS);
  const onCart = (event: Event) => {
    if ((event as CustomEvent).detail === handle && !cartReported && hasCart()) report();
  };
  target.addEventListener(CART_EVENT, onCart);
  return () => {
    clearTimeout(timer);
    target.removeEventListener(CART_EVENT, onCart);
  };
}

/** v1.4-b browse reminders: rendered on a product page only for a buyer with an account cookie. Failures are ignored. Renders nothing. */
export function BrowseBeacon({ handle, productId }: { handle: string; productId: string }) {
  useEffect(() => watchBrowse(handle, {
    post: (cart) => void shopPostJson(`${accountApiPath(handle)}/view`, { productId, cart }),
    hasCart: () => readCart(handle).length > 0,
    target: window,
  }), [handle, productId]);
  return null;
}
