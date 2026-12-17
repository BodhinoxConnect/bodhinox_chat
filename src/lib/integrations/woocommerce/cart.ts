import type { CommerceEventReason, RecordCommerceEventInput } from '@/lib/commerce/event-rules';
import { isCurrencyCode } from '@/lib/commerce/money';
import { CART_TOKEN, WOO_CART_LIMITS } from './cart-config';
import { wooPhoneToInternational, wooTotalMinor } from './mapping';

/**
 * A cart snapshot of the WordPress plugin → the checkout_abandoned store event. Pure: no I/O.
 * The snapshot carries no email, address or line items; anything else in the body is ignored.
 */

export interface WooCart {
  /** 'emptied' and 'ordered' carry the token only and end the cart. */
  type: 'cart' | 'emptied' | 'ordered';
  sentAt: number;
  token: string;
  phone: string;
  country: string;
  name: string | null;
  consent: boolean;
  currency: string;
  total: string;
  itemCount: number;
  firstItem: string;
  recoveryUrl: string;
}
export type WooCartMessage = WooCart | { type: 'ping'; sentAt: number };
export type WooCartError = 'version_invalid' | 'type_invalid' | 'sent_at_invalid' | 'token_invalid' | 'cart_invalid';

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v.trim() : null);

export function parseWooCart(body: unknown): WooCartMessage | { error: WooCartError } {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  if (b.v !== 1) return { error: 'version_invalid' };
  if (b.type !== 'cart' && b.type !== 'emptied' && b.type !== 'ordered' && b.type !== 'ping') return { error: 'type_invalid' };
  const sentAt = b.sent_at;
  if (typeof sentAt !== 'number' || !Number.isSafeInteger(sentAt) || sentAt <= 0) return { error: 'sent_at_invalid' };
  if (b.type === 'ping') return { type: 'ping', sentAt };
  if (typeof b.cart_token !== 'string' || !CART_TOKEN.test(b.cart_token)) return { error: 'token_invalid' };
  if (b.type === 'emptied' || b.type === 'ordered')
    return { type: b.type, sentAt, token: b.cart_token, phone: '', country: '', name: null, consent: false, currency: '', total: '', itemCount: 0, firstItem: '', recoveryUrl: '' };
  const phone = text(b.phone, 40), country = text(b.country, 2), first = text(b.first_name, 100), last = text(b.last_name, 100);
  const currency = text(b.currency, 3), total = text(b.total, 40), firstItem = text(b.first_item, 200), recoveryUrl = text(b.recovery_url, 2000);
  const items = b.item_count;
  if (phone === null || country === null || !/^([A-Za-z]{2})?$/.test(country) || first === null || last === null || firstItem === null
    || recoveryUrl === null || currency === null || !/^[A-Za-z]{3}$/.test(currency) || total === null || !/^\d{1,15}(\.\d{1,8})?$/.test(total)
    || typeof b.marketing_consent !== 'boolean' || typeof items !== 'number' || !Number.isInteger(items) || items < 0 || items > 100_000)
    return { error: 'cart_invalid' };
  return {
    type: 'cart', sentAt, token: b.cart_token, phone, country: country.toUpperCase(), name: `${first} ${last}`.trim() || null,
    consent: b.marketing_consent, currency: currency.toUpperCase(), total, itemCount: items, firstItem, recoveryUrl,
  };
}

/** Snapshots older (or further ahead) than an hour are refused, so a captured one is useless later. */
export function isFreshCart(sentAt: number, now: number = Date.now()): boolean {
  return Math.abs(now / 1000 - sentAt) <= WOO_CART_LIMITS.skewSeconds;
}

/**
 * The recovery link when it is on the store's own host (exact host and port, no login part; http only for an http
 * store), else null. It goes to a customer in our message, so it may never point anywhere else.
 */
export function pinnedRecoveryUrl(recoveryUrl: string, storeUrl: string): string | null {
  if (!recoveryUrl || recoveryUrl.length > 1000) return null;
  let url: URL, store: URL;
  try {
    url = new URL(recoveryUrl);
    store = new URL(storeUrl);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && store.protocol === 'http:')) return null;
  return url.host.toLowerCase() === store.host.toLowerCase() && url.href.length <= 1000 ? url.href : null;
}

/** Matches stopWooStore's prefix; an order key has a numeric third part, so the two cannot meet. */
export function wooCartDedupeKey(storeId: string, token: string): string {
  return `woocommerce:${storeId}:cart:${token}`;
}

/** Why this snapshot ends the cart's reminders instead of starting them. */
export function wooCartStopReason(cart: WooCart): CommerceEventReason | null {
  if (cart.type === 'ordered') return 'checkout_completed';
  if (cart.type === 'emptied' || cart.itemCount === 0) return 'cart_emptied';
  if (!cart.consent) return 'no_marketing_consent';
  return wooPhoneToInternational(cart.phone, cart.country) ? null : 'no_phone';
}

/** The store event of a consented cart. `recoveryUrl` must come from pinnedRecoveryUrl. */
export function wooCartEventInput(store: { accountId: string; storeId: string; storeUrl: string }, cart: WooCart, recoveryUrl: string,
  now: number = Date.now()): RecordCommerceEventInput {
  const payload: Record<string, unknown> = {
    checkout_token: cart.token,
    checkout_url: recoveryUrl,
    store_url: store.storeUrl,
    item_count: cart.itemCount,
    // A store clock that runs ahead must not push the reminder back.
    cart_seen_at: Math.min(cart.sentAt, Math.floor(now / 1000)),
    // When the box was first seen ticked (contact-marketing-consent.ts): cart-process.ts keeps it when the cart is updated.
    consent_at: new Date(Math.min(cart.sentAt * 1000, now)).toISOString(),
  };
  if (cart.firstItem) payload.first_item = cart.firstItem;
  if (isCurrencyCode(cart.currency)) {
    payload.currency = cart.currency;
    const total = wooTotalMinor(cart.total, cart.currency);
    if (total !== undefined) payload.total_minor = total;
  }
  return {
    accountId: store.accountId,
    source: 'woocommerce',
    event: 'checkout_abandoned',
    externalId: cart.token,
    dedupeKey: wooCartDedupeKey(store.storeId, cart.token),
    payload,
    phone: wooPhoneToInternational(cart.phone, cart.country),
    name: cart.name,
    marketingConsent: true,
  };
}
