'use client';

/**
 * A visitor's wishlist before the shop knows who they are, kept in their browser (localStorage). Only variant ids are
 * stored; names and prices come from the server. When the visitor comes in through a shop session (the WhatsApp code or a shop
 * link) the page saves this list to their contact (POST …/wishlist, action 'sync'). The list stays here too, for the shop's wish
 * list page, and what was saved is remembered: each entry goes to one contact, once. So a price-drop message can only go to the
 * contact who was identified first, not to the next one on this browser, and an entry removed there does not come back. Storage
 * can be blocked, so every read and write is guarded and the list then lives for the page only.
 */
export const WISHLIST_EVENT = 'bodhinox-shop-wishlist';
export const WISHLIST_LIMIT = 50;
const KEY = 'bodhinox-wishlist';
const SENT_KEY = 'bodhinox-wishlist-sent';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let memory: string[] = [];
let sentMemory: string[] = [];

/** Distinct well-formed variant ids, at most 50. */
export function cleanWishlist(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === 'string' && UUID.test(v)).map((v) => v.toLowerCase()))].slice(0, WISHLIST_LIMIT);
}

function read(key: string, fallback: string[]): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw !== null) return cleanWishlist(JSON.parse(raw));
  } catch { /* storage blocked: fall back to memory */ }
  return fallback;
}
function store(key: string, ids: string[]): void {
  try {
    if (ids.length) window.localStorage.setItem(key, JSON.stringify(ids));
    else window.localStorage.removeItem(key);
  } catch { /* storage blocked: memory only */ }
}

export const readWishlist = (): string[] => read(KEY, memory);

export function writeWishlist(ids: string[]): void {
  memory = cleanWishlist(ids);
  store(KEY, memory);
  // An entry taken out and saved again is a new one.
  markWishlistSent([]);
  window.dispatchEvent(new CustomEvent(WISHLIST_EVENT));
}

/** What no contact holds yet. */
export function unsentWishlist(): string[] {
  const sent = new Set(read(SENT_KEY, sentMemory));
  return readWishlist().filter((id) => !sent.has(id));
}

/** Remember that these entries are saved to a contact. */
export function markWishlistSent(ids: string[]): void {
  const sent = new Set([...read(SENT_KEY, sentMemory), ...cleanWishlist(ids)]);
  sentMemory = readWishlist().filter((id) => sent.has(id));
  store(SENT_KEY, sentMemory);
}

/** For useSyncExternalStore: tells the page when the list changes (here or in another tab). */
export function subscribeWishlist(onChange: () => void): () => void {
  window.addEventListener(WISHLIST_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => { window.removeEventListener(WISHLIST_EVENT, onChange); window.removeEventListener('storage', onChange); };
}

/** The list as one string, so the store snapshot compares by value. */
export const wishlistSnapshot = (): string => readWishlist().join(',');

/** Save or remove one variant; answers whether it is saved afterwards. */
export function toggleWishlist(variantId: string): boolean {
  const current = readWishlist();
  const id = variantId.toLowerCase();
  const saved = current.includes(id);
  writeWishlist(saved ? current.filter((v) => v !== id) : [...current, id]);
  return !saved;
}
