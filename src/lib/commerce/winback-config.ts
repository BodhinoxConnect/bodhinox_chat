import type { NudgeStatus } from './browse-reminder-config';

/**
 * v1.4-j: win-back messages (one marketing template N days after a buyer's last paid order) and the reorder reminder for
 * Shopify and WooCommerce orders. Both are on only when WINBACK_REMINDERS_ENABLED is exactly "true" (web and worker, read at
 * run time), and then only for a workspace that set them. Win-back also needs RFM_SEGMENTS_ENABLED (it finds buyers through
 * contact_purchase_stats); the reorder reminder needs EXTERNAL_ORDERS_ENABLED. Client-safe: the settings card imports it.
 */
export function winbackRemindersEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WINBACK_REMINDERS_ENABLED === 'true';
}

export const WINBACK_LIMITS = {
  /** Days between the last order and the message. */
  daysMin: 14, daysMax: 365, daysDefault: 60,
  /** Only buyers who passed the wait within this many days are found, so turning it on never messages old customers. */
  crossingDays: 7,
  /** At most one win-back per contact in this many days. */
  capDays: 90,
  /** Buyers queued per workspace and day. */
  perDay: 500,
  bpsMin: 100, bpsMax: 10000, hoursMin: 24, hoursMax: 720,
  /** The workspace's local hours in which the daily scan may run. */
  fromHour: 10, untilHour: 20,
  reorderDaysMin: 1, reorderDaysMax: 365,
} as const;

/** What an admin saves. `external_reorder_after_days` null = no reorder reminder for store orders. */
export interface WinbackInput {
  enabled: boolean;
  after_days: number;
  template: { name: string; language: string } | null;
  coupon: { percent_bps: number; hours: number } | null;
  external_reorder_after_days: number | null;
}

/** GET /api/commerce/marketing-settings/winback. With the switch off only `available: false`. */
export type WinbackView = { available: false } | ({
  available: true;
  /** The saved template is an approved MARKETING one right now. */
  template_usable: boolean;
  /** The best-customer groups are on and calculated; without them no buyer is found. */
  segments_ready: boolean;
  external_orders_on: boolean;
  /** A repeat_purchase order notice template is set. */
  reorder_template_set: boolean;
  /** Win-back messages of the last 30 days, per status. */
  stats: { status: NudgeStatus; count: number }[];
} & WinbackInput);
