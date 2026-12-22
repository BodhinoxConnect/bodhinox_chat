/**
 * The price rules of a change to many products at once. Pure: the preview and the save run the same function on the server, so what is
 * shown is what is written. Money is in the currency's minor units; a percentage is in basis points (1000 = 10%), below zero to lower.
 */
export const BULK_PRICE_MODES = ['set', 'percent', 'amount'] as const;
export const BULK_ROUNDINGS = ['none', 'whole', 'nine'] as const;
export interface BulkPriceRule { mode: (typeof BULK_PRICE_MODES)[number]; value: number; round: (typeof BULK_ROUNDINGS)[number] }
/** The compare-at price afterwards: a given one (null takes it away), or the price as it was before this change. */
export type BulkCompareRule = { mode: 'set'; value: number | null } | { mode: 'old' };

/** `whole` rounds to the nearest whole unit; `nine` goes up to the next whole unit that ends in 9 (499, 1299). */
function rounded(value: number, round: BulkPriceRule['round'], exponent: number): number {
  if (round === 'none') return value;
  const unit = 10 ** exponent;
  if (round === 'whole') return Math.round(value / unit) * unit;
  return (Math.ceil((Math.ceil(value / unit) + 1) / 10) * 10 - 1) * unit;
}

/**
 * The new price of one variant, or null where the rule cannot make one: a variant with no price takes only a set price, and a result
 * of nothing, below nothing or above `max` is left alone.
 */
export function bulkPrice(current: number | null, rule: BulkPriceRule, exponent: number, max: number): number | null {
  if (rule.mode !== 'set' && current === null) return null;
  const raw = rule.mode === 'set' ? rule.value
    : rule.mode === 'percent' ? Math.round((current! * (10_000 + rule.value)) / 10_000) : current! + rule.value;
  if (raw <= 0) return null;
  const next = rounded(raw, rule.round, exponent);
  return next > 0 && next <= max ? next : null;
}

export const bulkCompare = (before: number | null, current: number | null, rule: BulkCompareRule | null): number | null =>
  rule === null ? current : rule.mode === 'set' ? rule.value : before;
