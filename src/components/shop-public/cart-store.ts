'use client';

/**
 * The public shop's cart, kept in the visitor's browser (localStorage, one
 * key per shop). Only variant ids and quantities are stored; names and prices
 * always come back from the server (POST …/cart). Storage can be missing or
 * blocked (private windows), so every read and write is guarded and the cart
 * then lives for the page only.
 */
export interface BrowserCartLine { variantId: string; qty: number }

export const CART_EVENT = 'bodhinox-shop-cart';
/** The side cart (side-cart.tsx) listens for these: something was added, and a cart link was pressed. */
export const CART_ADDED_EVENT = 'bodhinox-shop-cart-added';
export const CART_OPEN_EVENT = 'bodhinox-shop-cart-open';
export const MAX_QTY = 99;
export const MAX_LINES = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const memory = new Map<string, BrowserCartLine[]>();
const key = (handle: string) => `bodhinox-cart:${handle}`;

/** Keep only well-formed lines, merged by variant, quantities clamped. */
export function cleanCart(value: unknown): BrowserCartLine[] {
  if (!Array.isArray(value)) return [];
  const merged = new Map<string, number>();
  for (const line of value) {
    const id = line && typeof line === 'object' ? (line as Record<string, unknown>).variantId : null;
    const qty = line && typeof line === 'object' ? (line as Record<string, unknown>).qty : null;
    if (typeof id !== 'string' || !UUID.test(id) || typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1) continue;
    merged.set(id, Math.min(MAX_QTY, (merged.get(id) ?? 0) + qty));
  }
  return [...merged].slice(0, MAX_LINES).map(([variantId, qty]) => ({ variantId, qty }));
}

export function readCart(handle: string): BrowserCartLine[] {
  try {
    const raw = window.localStorage.getItem(key(handle));
    if (raw !== null) return cleanCart(JSON.parse(raw));
  } catch { /* storage blocked: fall back to memory */ }
  return memory.get(handle) ?? [];
}

export function writeCart(handle: string, lines: BrowserCartLine[]): void {
  const clean = cleanCart(lines);
  memory.set(handle, clean);
  try {
    if (clean.length) window.localStorage.setItem(key(handle), JSON.stringify(clean));
    else window.localStorage.removeItem(key(handle));
  } catch { /* storage blocked: memory only */ }
  window.dispatchEvent(new CustomEvent(CART_EVENT, { detail: handle }));
}

/** How many more of a variant the cart can take; `available` is the stock left (null = no limit). */
export function cartRoom(handle: string, variantId: string, available: number | null = null): number {
  const cap = available === null ? MAX_QTY : Math.max(0, Math.min(MAX_QTY, Math.floor(available)));
  return Math.max(0, cap - (readCart(handle).find((l) => l.variantId === variantId)?.qty ?? 0));
}

/** Add to the line, which never holds more than can be bought. False when it has all of that already, so nothing was added. */
export function addToCart(handle: string, variantId: string, qty: number, available: number | null = null): boolean {
  const more = Math.min(qty, cartRoom(handle, variantId, available));
  if (more <= 0) return false;
  const lines = readCart(handle);
  const next = (lines.find((l) => l.variantId === variantId)?.qty ?? 0) + more;
  writeCart(handle, lines.some((l) => l.variantId === variantId)
    ? lines.map((l) => (l.variantId === variantId ? { variantId, qty: next } : l))
    : [...lines, { variantId, qty: next }]);
  window.dispatchEvent(new CustomEvent(CART_ADDED_EVENT, { detail: handle }));
  return true;
}

/** On the header's and the tab bar's cart link: the side cart opens when the shop has one; otherwise, and for a new tab, it is the link to the cart page. */
export const openSideCart = (handle: string) => (event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault: () => void }) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  // The side cart cancels this event when it opens.
  if (!window.dispatchEvent(new CustomEvent(CART_OPEN_EVENT, { detail: handle, cancelable: true }))) event.preventDefault();
};

export function setLineQty(handle: string, variantId: string, qty: number): void {
  writeCart(handle, readCart(handle).flatMap((l) => (l.variantId !== variantId ? [l] : qty > 0 ? [{ variantId, qty: Math.min(MAX_QTY, qty) }] : [])));
}

export const cartCount = (lines: BrowserCartLine[]) => lines.reduce((n, l) => n + l.qty, 0);
