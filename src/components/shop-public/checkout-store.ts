'use client';

/**
 * What the public shop's browser keeps about checkout (localStorage, one key
 * per shop; every read and write guarded, as in cart-store.ts):
 * - the latest checkout link token with its expiry, so the cart page's
 *   Checkout button goes back to it without a new code while it is valid;
 * - the pincode and coupon the buyer typed on the cart page, carried once
 *   into the checkout so they are not typed twice;
 * - a one-time "replace the checkout's cart with the browser cart" mark set by
 *   that Checkout button;
 * - which checkout is a "Buy now" one: it keeps to its one item, and the cart's own checkout stays the remembered one.
 * The token is only ever sent back to this shop's own pages and APIs.
 */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const tokenKey = (handle: string) => `bodhinox-checkout:${handle}`;
const carryKey = (handle: string) => `bodhinox-checkout-carry:${handle}`;
const replaceKey = (handle: string) => `bodhinox-checkout-replace:${handle}`;
const oneKey = (handle: string) => `bodhinox-checkout-one:${handle}`;

function read(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}
function write(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch { /* storage blocked: nothing kept */ }
}

/** A remembered checkout that is still open, or null (an expired one is forgotten). */
export function readCheckout(handle: string, now = Date.now()): { token: string; expiresAt: string } | null {
  const value = read(tokenKey(handle)) as { token?: unknown; expiresAt?: unknown } | null;
  if (!value || typeof value.token !== 'string' || !TOKEN.test(value.token) || typeof value.expiresAt !== 'string') return null;
  const ends = Date.parse(value.expiresAt);
  if (!Number.isFinite(ends) || ends <= now) { write(tokenKey(handle), null); return null; }
  return { token: value.token, expiresAt: value.expiresAt };
}

export function rememberCheckout(handle: string, token: string, expiresAt: string): void {
  if (TOKEN.test(token)) write(tokenKey(handle), { token, expiresAt });
}

/** Forgets this checkout; another one that is remembered stays. */
export function forgetCheckout(handle: string, token: string): void {
  if (readCheckout(handle)?.token === token) write(tokenKey(handle), null);
}

/** A "Buy now" order of this item was started. `url` is its checkout's; null on WhatsApp, where the link comes later. */
export function markOneItem(handle: string, variantId: string, url: string | null): void {
  write(oneKey(handle), { variantId, token: url?.split(/[?#]/)[0].split('/').pop() ?? null });
}

/** An ordinary order was started: a "Buy now" whose WhatsApp link was never opened no longer waits for its checkout. */
export function dropWaitingOneItem(handle: string): void {
  if ((read(oneKey(handle)) as { token?: unknown } | null)?.token === null) write(oneKey(handle), null);
}

/** Whether a checkout is the "Buy now" one. Without a token yet, it is the first new one that holds just that item. */
export function isOneItem(handle: string, token: string, cart: ReadonlyArray<{ variantId: string }>): boolean {
  const mark = read(oneKey(handle)) as { variantId?: unknown; token?: unknown } | null;
  if (!mark) return false;
  if (mark.token) return mark.token === token;
  if (cart.length !== 1 || cart[0].variantId !== mark.variantId || readCheckout(handle)?.token === token) return false;
  write(oneKey(handle), { variantId: mark.variantId, token });
  return true;
}

export interface CheckoutCarry { pincode: string | null; coupon: string | null }

export function writeCarry(handle: string, carry: CheckoutCarry): void {
  write(carryKey(handle), carry.pincode || carry.coupon ? carry : null);
}

/** The carried pincode and coupon, read once (then cleared). */
export function takeCarry(handle: string): CheckoutCarry | null {
  const value = read(carryKey(handle)) as { pincode?: unknown; coupon?: unknown } | null;
  write(carryKey(handle), null);
  if (!value) return null;
  const pincode = typeof value.pincode === 'string' && /^[1-9][0-9]{5}$/.test(value.pincode) ? value.pincode : null;
  const coupon = typeof value.coupon === 'string' && /^[A-Z0-9_-]{3,32}$/.test(value.coupon) ? value.coupon : null;
  return pincode || coupon ? { pincode, coupon } : null;
}

export function markReplaceCart(handle: string): void {
  write(replaceKey(handle), true);
}

/** True once after the cart page's Checkout button: the checkout takes the browser cart as it is now. */
export function takeReplaceCart(handle: string): boolean {
  const marked = read(replaceKey(handle)) === true;
  if (marked) write(replaceKey(handle), null);
  return marked;
}
