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
