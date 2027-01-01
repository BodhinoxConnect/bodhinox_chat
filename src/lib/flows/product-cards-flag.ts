/**
 * Backlog 304: "Send a product" as a card in Instagram flows, and the seller's own highlights and button text on a product page of
 * the shop. Off by default: the step is not offered, cannot be published and does not run on Instagram, and the texts are neither
 * asked nor shown, until PRODUCT_CARDS_ENABLED=true (exactly). Set it on the worker first, then on web. No imports, so the dry run may read it.
 */
export function productCardsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRODUCT_CARDS_ENABLED?.trim() === 'true';
}

/** The seller's own texts on one product page (the same limits as the database's check). */
export const PRODUCT_TEXT_LIMITS = { highlights: 300, buyButton: 30 } as const;
