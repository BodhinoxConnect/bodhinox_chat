/**
 * The Discounts page (Online store): coupons, automatic discounts, discount rules and free gift rules in one list.
 * Pure and client-safe: status, filtering, what may be deleted and the body that pauses or resumes each kind.
 */
import type { AutoDiscountView } from './auto-discount-rules';
import type { CouponView } from './coupons';
import type { DiscountRuleView, GiftRuleView } from './price-rules-store';

export const DISCOUNT_TYPES = ['coupon', 'auto', 'rule', 'gift'] as const;
export type DiscountType = (typeof DISCOUNT_TYPES)[number];
export const DISCOUNT_STATUSES = ['active', 'scheduled', 'paused', 'ended', 'used_up'] as const;
export type DiscountStatus = (typeof DISCOUNT_STATUSES)[number];

export type DiscountItem =
  | { type: 'coupon'; item: CouponView }
  | { type: 'auto'; item: AutoDiscountView }
  | { type: 'rule'; item: DiscountRuleView }
  | { type: 'gift'; item: GiftRuleView };

export type DiscountRow = DiscountItem & {
  title: string;
  status: DiscountStatus;
  /** Orders that used it (a coupon: redemptions that were not released). */
  uses: number;
};

/** Order counts keyed by usageKey: orders keep names and kinds of discounts, and gift lines their variant. */
export type DiscountUsage = Record<string, number>;

export function usageKey(row: DiscountItem): string {
  if (row.type === 'gift') return `gift:${row.item.gift_variant_id}`;
  if (row.type === 'rule') return `price_rule:${row.item.name}`;
  return `${row.type === 'auto' ? row.item.kind : 'coupon'}:${row.type === 'auto' ? row.item.name : row.item.code}`;
}

export function discountStatus(
  d: { active: boolean; starts_at: string | null; ends_at: string | null }, uses: number, max: number | null, now: Date,
): DiscountStatus {
  if (d.ends_at && new Date(d.ends_at) <= now) return 'ended';
  if (max !== null && uses >= max) return 'used_up';
  if (!d.active) return 'paused';
  if (d.starts_at && new Date(d.starts_at) > now) return 'scheduled';
  return 'active';
}

export function discountRow(row: DiscountItem, usage: DiscountUsage, now: Date): DiscountRow {
  const uses = row.type === 'coupon' ? row.item.redemptions : usage[usageKey(row)] ?? 0;
  const max = row.type === 'coupon' ? row.item.max_redemptions : null;
  return { ...row, title: row.type === 'coupon' ? row.item.code : row.item.name, uses, status: discountStatus(row.item, uses, max, now) };
}

export function filterDiscounts(rows: DiscountRow[], f: { search: string; type: DiscountType | ''; status: DiscountStatus | '' }): DiscountRow[] {
  const q = f.search.trim().toLowerCase();
  return rows.filter((r) => (!q || r.title.toLowerCase().includes(q)) && (!f.type || r.type === f.type) && (!f.status || r.status === f.status));
}

/** A code is never deleted (redemptions refer to it), nor is a rule an order has used: those are paused. */
export const canDeleteDiscount = (row: DiscountRow): boolean => row.type !== 'coupon' && row.uses === 0;

export const DISCOUNT_PATHS: Record<DiscountType, string> = {
  coupon: 'coupons', auto: 'auto-discounts', rule: 'discount-rules', gift: 'gift-rules',
};

/** The PATCH body that keeps everything as saved and sets `active`. */
export function activeBody(row: DiscountItem, active: boolean): Record<string, unknown> {
  if (row.type === 'coupon') {
    const c = row.item;
    return {
      min_subtotal_minor: c.min_subtotal_minor, max_discount_minor: c.max_discount_minor, starts_at: c.starts_at, ends_at: c.ends_at,
      max_redemptions: c.max_redemptions, per_contact_limit: c.per_contact_limit, active,
    };
  }
  const base = { expected_version: row.item.version, name: row.item.name, active, starts_at: row.item.starts_at, ends_at: row.item.ends_at };
  if (row.type === 'gift') {
    const g = row.item;
    return { ...base, min_subtotal_minor: g.min_subtotal_minor, trigger_product_id: g.trigger_product_id, gift_variant_id: g.gift_variant_id };
  }
  if (row.type === 'rule') {
    const r = row.item;
    return { ...base, product_id: r.product_id, category_id: r.category_id, group_id: r.group_id, kind: r.kind, value: r.value, combinable: r.combinable };
  }
  const a = row.item;
  return {
    ...base, kind: a.kind, min_subtotal_minor: a.min_subtotal_minor,
    ...(a.amount_minor !== null ? { amount_minor: a.amount_minor } : {}), ...(a.percent_bps !== null ? { percent_bps: a.percent_bps } : {}),
    ...(a.kind === 'buy_x_get_y' ? { buy_qty: a.buy_qty, get_qty: a.get_qty, product_ids: a.product_ids } : {}),
  };
}
