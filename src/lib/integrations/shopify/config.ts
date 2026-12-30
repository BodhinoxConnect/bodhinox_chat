/**
 * Shopify app configuration from the environment. Server only.
 *   SHOPIFY_API_KEY     the app's client id
 *   SHOPIFY_API_SECRET  the app's client secret (OAuth HMAC, webhook HMAC, code exchange)
 *   SHOPIFY_SCOPES      optional; defaults to DEFAULT_SHOPIFY_SCOPES
 * When the key or secret is missing the integration is off: the settings card
 * says so and every Shopify route answers 503.
 */

export const DEFAULT_SHOPIFY_SCOPES = 'read_orders,read_checkouts,read_customers,read_fulfillments';
/** Admin API version of every call (all GraphQL). Webhook payloads use the version set in the Shopify app itself. */
export const SHOPIFY_API_VERSION = '2026-10';

export interface ShopifyConfig {
  apiKey: string;
  apiSecret: string;
  scopes: string[];
}

/**
 * Asks Shopify for tokens that expire: for new connections, and in exchange for the lasting token of stores connected before.
 * Off: no store is changed. Stores that already have an expiring token are renewed whatever this says (store.ts).
 */
export function shopifyExpiringTokensEnabled(): boolean {
  return process.env.SHOPIFY_EXPIRING_TOKENS_ENABLED === 'true';
}

/** Cancelling a Shopify order needs this permission. It is not in the list above: an admin allows it later, per store (install/route.ts). */
export const SHOPIFY_CANCEL_SCOPE = 'write_orders';

/** A person may cancel an unpaid Shopify order that is marked as a possible duplicate (B02 329 c, order-cancel.ts). */
export function shopifyOrderCancelEnabled(): boolean {
  return process.env.SHOPIFY_ORDER_CANCEL_ENABLED === 'true';
}

export const allowsOrderCancel = (scopes: string): boolean => parseScopes(scopes).includes(SHOPIFY_CANCEL_SCOPE);

export function parseScopes(value: string | null | undefined): string[] {
  return [...new Set((value ?? '').split(',').map((s) => s.trim()).filter((s) => /^[a-z_]{1,64}$/.test(s)))];
}

export function shopifyConfig(env: NodeJS.ProcessEnv = process.env): ShopifyConfig | null {
  const apiKey = env.SHOPIFY_API_KEY?.trim();
  const apiSecret = env.SHOPIFY_API_SECRET?.trim();
  if (!apiKey || !apiSecret) return null;
  const scopes = parseScopes(env.SHOPIFY_SCOPES || DEFAULT_SHOPIFY_SCOPES);
  return { apiKey, apiSecret, scopes: scopes.length ? scopes : parseScopes(DEFAULT_SHOPIFY_SCOPES) };
}

/** True when every required scope was granted (a write_x scope includes read_x). */
export function scopesSatisfied(required: string[], granted: string[]): boolean {
  const have = new Set(granted);
  return required.every((scope) => have.has(scope) || (scope.startsWith('read_') && have.has(`write_${scope.slice(5)}`)));
}
