/**
 * Orders of a connected store (Shopify, WooCommerce; v1.2-b): which rows they are, the number the buyer sees, the
 * link to the order in the store's own admin, and the builder's public switch. The store decides everything about
 * such an order, so it is read-only here. Pure and client-safe (no database, no server imports).
 */

/** The same list as EXTERNAL_ORDER_SOURCES (server) and DORMANT_ORDER_SOURCES (event triggers); a test keeps them equal. */
export const STORE_ORDER_SOURCES = ['shopify', 'woocommerce'] as const;
export type StoreOrderSource = (typeof STORE_ORDER_SOURCES)[number];

export const isStoreOrderSource = (source: unknown): source is StoreOrderSource =>
  (STORE_ORDER_SOURCES as readonly unknown[]).includes(source);

/** Nothing is charged or changed here: a store's order, or (340) a WhatsApp cart that the customer finished in the store. */
export const isManagedInStore = (o: { source?: unknown; finished_at?: unknown; paid_at?: unknown }): boolean =>
  isStoreOrderSource(o.source) || (Boolean(o.finished_at) && !o.paid_at);

/**
 * The store's own order number without its "#", or null for an order that has none. A WooCommerce external_id is
 * `<store id>:<order id>`: the store id is never shown.
 */
export function storeOrderNumber(o: { source?: string | null; external_id: string | null; external_number?: string | null }): string | null {
  const number = o.external_number?.trim().replace(/^#/, '').trim().slice(0, 64);
  if (number) return number;
  if (!isStoreOrderSource(o.source) || !o.external_id) return null;
  return o.external_id.slice(o.external_id.lastIndexOf(':') + 1) || null;
}

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

/** The order in the store's own admin, built only from stored values; null when any of them is missing or malformed. */
export function storeOrderAdminUrl(input: {
  source: string; externalId: string | null;
  /** Shopify: orders.external_store_id. */
  shopDomain: string | null;
  /** WooCommerce: woocommerce_stores.store_url. */
  storeUrl: string | null;
}): string | null {
  const id = input.externalId ? input.externalId.slice(input.externalId.lastIndexOf(':') + 1) : '';
  if (!/^\d{1,20}$/.test(id)) return null;
  if (input.source === 'shopify') {
    return input.shopDomain && SHOP_DOMAIN.test(input.shopDomain) ? `https://${input.shopDomain}/admin/orders/${id}` : null;
  }
  if (input.source !== 'woocommerce' || !input.storeUrl) return null;
  let store: URL;
  try {
    store = new URL(input.storeUrl);
  } catch {
    return null;
  }
  if (store.protocol !== 'https:' || store.username || store.password) return null;
  return `${store.origin}${store.pathname.replace(/\/+$/, '')}/wp-admin/post.php?post=${id}&action=edit`;
}

/**
 * The builders offer store sources only when this is exactly "true" (read when the web image is built). It is the
 * browser's twin of EXTERNAL_ORDERS_ENABLED, which decides on the server whether a rule or flow really runs.
 */
export const storeOrderTriggersOn = (): boolean => process.env.NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED === 'true';
