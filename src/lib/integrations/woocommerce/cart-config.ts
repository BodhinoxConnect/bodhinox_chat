/**
 * v1.4-c WooCommerce abandoned carts, sent by the WordPress plugin. On only when WOOCOMMERCE_CART_ENABLED is exactly
 * "true" (web and worker, read at run time). Off: the cart route answers 404, the rule cannot be saved, the plugin's order
 * meta is ignored and a reminder that is already queued is skipped ('disabled').
 */
export function wooCartEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WOOCOMMERCE_CART_ENABLED === 'true';
}

export const WOO_CART_LIMITS = { maxBytes: 32_768, skewSeconds: 3600, minDelayMinutes: 15, ratePerMinute: 600 } as const;

/** Order meta the plugin writes. No leading underscore, so WooCommerce includes it in the order webhook. */
export const WOO_PLUGIN_META = { cartToken: 'bodhinox_cart_token', optin: 'bodhinox_whatsapp_optin' } as const;

/** Signed in front of the body, so a cart signature and an order webhook signature can never stand in for each other. */
export const WOO_CART_SIGNATURE_PREFIX = 'bodhinox-cart-v1\n';

export const CART_TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
