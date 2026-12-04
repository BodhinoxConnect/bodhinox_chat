// Billing intervals, shared by the server and the browser (no I/O).

import type { BillingInterval } from './provider';

/** Length in months, shortest interval first. A quarterly Razorpay plan is period "monthly", interval 3. */
export const INTERVAL_MONTHS: Record<BillingInterval, number> = { month: 1, quarter: 3, year: 12 };
export const INTERVALS = Object.keys(INTERVAL_MONTHS) as BillingInterval[];

/** Whether a value is a billing interval (request bodies, env seeds). */
export const isBillingInterval = (v: unknown): v is BillingInterval => v === 'month' || v === 'quarter' || v === 'year';

/**
 * Whole percent saved by paying `amountMinor` per `interval` instead of `monthlyMinor` every month,
 * or null when there is no monthly price to compare with or nothing is saved.
 */
export function savePercent(amountMinor: number, interval: BillingInterval, monthlyMinor: number | null | undefined): number | null {
  if (!monthlyMinor || monthlyMinor <= 0 || interval === 'month') return null;
  const pct = Math.round((1 - amountMinor / (monthlyMinor * INTERVAL_MONTHS[interval])) * 100);
  return pct > 0 ? pct : null;
}

/** An add-on pack's price lines (excl. GST): per month, plus optional whole-period prices. */
export interface AddonPackPrice { kind: string; amountMinor: number; amountMinorQuarter?: number; amountMinorYear?: number }

/**
 * What one pack costs for a billing period of `interval` (null: monthly), excl. GST: the explicit
 * quarterly or yearly price when set, else the monthly price times the months. AI message packs are
 * one-time and always cost their own price.
 */
export function addonPeriodMinor(pack: AddonPackPrice, interval: BillingInterval | null): number {
  if (pack.kind === 'ai_messages' || !interval || interval === 'month') return pack.amountMinor;
  const explicit = interval === 'quarter' ? pack.amountMinorQuarter : pack.amountMinorYear;
  return explicit ?? pack.amountMinor * INTERVAL_MONTHS[interval];
}
