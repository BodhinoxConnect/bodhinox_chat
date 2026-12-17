import { customerTokenFrom } from './shop-customer-cookie';

/**
 * v1.4-b browse reminders: one "still interested?" message to a signed-in shop buyer who looked at products and added nothing.
 * On only when BROWSE_REMINDER_ENABLED is exactly "true" (web and worker, read at run time), and then only for a workspace that
 * turned them on. Client-safe: the settings card imports the limits and types.
 */
export function browseReminderEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.BROWSE_REMINDER_ENABLED === 'true';
}

/** Whether a shop page reports to the view route: the switch is on and the visitor has an account cookie (the server checks the session). */
export function shouldReportBrowse(cookieHeader: string | null, env: Record<string, string | undefined> = process.env): boolean {
  return browseReminderEnabled(env) && customerTokenFrom(cookieHeader) !== null;
}

export const BROWSE_LIMITS = {
  /** Minutes between the buyer's last product view and the reminder. */
  delayMin: 30, delayMax: 1440, delayDefault: 120,
  /** At most one reminder per contact in this many days. */
  cooldownDays: 7,
  /** On top of the store's own wait: how far back views, carts and orders count (so a 24-hour wait still finds its view). */
  windowHours: 24,
  /** The same product viewed again inside this time refreshes its row instead of adding one. */
  repeatViewMinutes: 30,
} as const;

export type NudgeStatus = 'pending' | 'sent' | 'skipped' | 'failed' | 'outcome_unknown';

/** What an admin saves. */
export interface BrowseSettingsInput { enabled: boolean; delay_minutes: number; template: { name: string; language: string } | null }

/** GET /api/commerce/marketing-settings/browse-reminder. With the switch off only `available: false`. */
export type BrowseSettingsView = { available: false } | {
  available: true;
  enabled: boolean;
  delay_minutes: number;
  template_name: string | null;
  language: string | null;
  /** The saved template is an approved MARKETING one right now. */
  template_usable: boolean;
  /** The last 30 days, per status. */
  stats: { status: NudgeStatus; count: number }[];
};
