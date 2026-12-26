/**
 * Where a WhatsApp catalogue cart is finished (backlog 340, `commerce_settings.whatsapp_cart_checkout`). The setting is read and shown only
 * while SHOPIFY_CART_LINK_ENABLED is exactly "true" (worker and web); otherwise carts go to the Bodhinox checkout as before.
 */
export const CART_CHECKOUTS = ['bodhinox', 'shopify', 'none'] as const;
export type CartCheckout = (typeof CART_CHECKOUTS)[number];
export const isCartCheckout = (value: unknown): value is CartCheckout => (CART_CHECKOUTS as readonly unknown[]).includes(value);

export const shopifyCartLinkEnabled = (): boolean => process.env.SHOPIFY_CART_LINK_ENABLED === 'true';
