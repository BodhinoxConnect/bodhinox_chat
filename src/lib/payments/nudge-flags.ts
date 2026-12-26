/**
 * ie-f: the two switches and the limits of the payment nudges. Both are off unless exactly `true`, on web and worker, read at run
 * time; each workspace also turns its own half on (payment_nudge_settings). Client-safe: the settings card imports the limits.
 *
 * COD_TO_PREPAID_ENABLED     a cash-on-delivery buyer is offered a discount to pay online now
 * PAYMENT_REMINDERS_ENABLED  one or two reminders for a payment link that is still unpaid
 * INSTAGRAM_PAYMENT_REMINDERS_ENABLED  backlog 352: the same reminders in Instagram chats; needs the one above and INSTAGRAM_ENABLED too
 */
type Env = Record<string, string | undefined>;

export const codToPrepaidEnabled = (env: Env = process.env): boolean => env.COD_TO_PREPAID_ENABLED === 'true';
export const paymentRemindersEnabled = (env: Env = process.env): boolean => env.PAYMENT_REMINDERS_ENABLED === 'true';

export const instagramPaymentRemindersEnabled = (env: Env = process.env): boolean =>
  env.INSTAGRAM_PAYMENT_REMINDERS_ENABLED === 'true' && paymentRemindersEnabled(env) && env.INSTAGRAM_ENABLED?.trim() === 'true';

export const COD_PREPAID_LIMITS = {
  bpsMin: 1, bpsMax: 5000, hoursMin: 1, hoursMax: 48,
  /** The smallest amount a payment link takes. */
  minAmountMinor: 100,
} as const;
export const REMINDER_LIMITS = { gapMinMinutes: 30, gapMaxMinutes: 10_080 } as const;
