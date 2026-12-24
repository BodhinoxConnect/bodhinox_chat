/**
 * v1.4-a abandoned cart series: up to three reminders for one cart, each with its own template and an optional
 * single-use discount code. On only when CART_REMINDER_SERIES_ENABLED is exactly "true" (web and worker, read at run
 * time), and then only for a workspace that saved its steps; otherwise the one reminder goes as before.
 */
export function cartReminderSeriesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CART_REMINDER_SERIES_ENABLED === 'true';
}

export const CART_SERIES_MAX_STEPS = 3;

export const CART_SERIES_LIMITS = {
  /** Minutes after the step before it was sent (steps 2 and 3). */
  laterDelayMin: 60, laterDelayMax: 4320,
  couponBpsMin: 100, couponBpsMax: 10000,
  couponHoursMin: 1, couponHoursMax: 168,
  /** The cart link stays open at least this long after a reminder, up to sessionMaxHours from the cart's start (STOREFRONT_TTL). */
  keepOpenHours: 24, sessionMaxHours: 168,
} as const;

/** One saved step (shop_marketing_settings.abandoned_cart_steps). */
export interface CartSeriesStep {
  /** null on step 1, whose delay is the store's abandoned_cart_delay_minutes. */
  delay_minutes: number | null;
  template_name: string;
  language: string;
  coupon: { percent_bps: number; hours: number } | null;
}

export type CartStepStatus = 'pending' | 'sent' | 'skipped' | 'failed' | 'outcome_unknown';

/** GET /api/commerce/marketing-settings/cart-series. With the switch off everything but `enabled` is null. */
export interface CartSeriesView {
  enabled: boolean;
  first_delay_minutes: number | null;
  steps: CartSeriesStep[] | null;
  /** The last 30 days, per step and status. */
  stats: { step: number; status: CartStepStatus; count: number }[] | null;
}
