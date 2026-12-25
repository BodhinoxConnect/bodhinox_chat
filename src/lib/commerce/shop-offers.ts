/**
 * The shop's automatic discounts as the product page tells them: as rules ("10% off on orders of ₹999 or more"), never as a price, which only
 * the checkout works out. Stored coupons are not among them. Plain values, as a page's data is kept for a while (shop-cache.ts), so the dates
 * go with each rule and are looked at when the page is drawn. Client-safe.
 */
import type { AutoDiscountKind, PricingAutoDiscount } from './auto-discounts';

export interface ShopOffer {
  kind: AutoDiscountKind;
  minMinor: number;
  amountMinor: number | null;
  /** Basis points: 1000 is 10%. */
  percentBps: number | null;
  buyQty: number | null;
  getQty: number | null;
  startsAt: string | null;
  endsAt: string | null;
  /** It counts for other products too, but not for all. */
  some?: true;
}
/** With the products it is for; none named: every product. For the builder, whose canvas shows one product or another. */
export interface OfferRule extends Omit<ShopOffer, 'some'> { productIds: string[] }

/** The order they are told in. */
const ORDER: readonly AutoDiscountKind[] = ['amount_off_over', 'percent_off_over', 'buy_x_get_y', 'free_shipping_over', 'prepaid'];

export const offerRules = (rules: readonly PricingAutoDiscount[]): OfferRule[] => rules.filter((r) => r.active).map((r) => ({
  kind: r.kind, minMinor: r.minSubtotalMinor, amountMinor: r.amountMinor, percentBps: r.percentBps, buyQty: r.buyQty, getQty: r.getQty,
  startsAt: r.startsAt?.toISOString() ?? null, endsAt: r.endsAt?.toISOString() ?? null, productIds: r.productIds,
}));

/** The rules that can count for an order with this product, without the ids of others. Nothing is sent for a digital product, so delivery says nothing there. */
export const offersFor = (rules: readonly OfferRule[], product: { id: string; digital: boolean }): ShopOffer[] => rules
  .filter((r) => (r.kind === 'buy_x_get_y' ? !r.productIds.length || r.productIds.includes(product.id) : r.kind !== 'free_shipping_over' || !product.digital))
  .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.minMinor - b.minMinor)
  .map(({ productIds, ...rule }) => ({ ...rule, ...(productIds.length > 1 && { some: true as const }) }));

/** Those that run at this moment, like autoDiscountLive(): from the start on, and not at the end any more. */
export const runningOffers = (offers: readonly ShopOffer[], now = Date.now()): ShopOffer[] =>
  offers.filter((o) => (!o.startsAt || Date.parse(o.startsAt) <= now) && (!o.endsAt || Date.parse(o.endsAt) > now));

/** Whether a product can be paid on delivery, and what that costs. Which addresses have it is only known at the checkout. */
export interface ShopCod { available: boolean; feeMinor: number }
