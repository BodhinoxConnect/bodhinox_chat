/**
 * Product carousel from the inbox's "Send products" (v3.0-h): 2 to 10 catalogue products as swipeable cards in an
 * ordinary chat message. Off unless exactly "true". Browser-safe.
 *
 * PRODUCT_CAROUSEL_ENABLED (web): POST /api/whatsapp/send-product accepts kind 'product_carousel'; unset, it is
 * refused like any unknown kind.
 * NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED (build): the dialog shows the Carousel tab.
 */
export const PRODUCT_CAROUSEL_LIMITS = { minCards: 2, maxCards: 10, body: 1024 } as const;

export function productCarouselEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRODUCT_CAROUSEL_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function productCarouselPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED === 'true';
}
