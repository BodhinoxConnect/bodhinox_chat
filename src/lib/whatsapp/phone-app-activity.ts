/**
 * v1.1-e: how long a number that is also used in the WhatsApp Business app
 * (coexistence) has shown no activity from the phone. Meta disconnects such a
 * number when its app is not opened for 14 days, and sends nothing when the app
 * is merely opened: we see only messages sent and contacts changed there
 * (whatsapp_config.phone_app_last_seen_at), so the count can be too high, never
 * too low. No imports, so the numbers module and the browser can both use it.
 */
export const PHONE_APP_DEADLINE_DAYS = 14;
/** Days without activity at which owners and admins are told. */
export const PHONE_APP_WARN_DAYS = [10, 12, 13] as const;
export type PhoneAppStage = (typeof PHONE_APP_WARN_DAYS)[number];

/** Meta events that end a WhatsApp Business app connection (for one, when the app is not opened for 14 days). */
export const COEXISTENCE_OFFBOARD_EVENTS: ReadonlySet<string> = new Set(['PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED']);

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PhoneAppActivity {
  /** The last activity seen, or the time the number was connected when none was seen since. */
  last_seen_at: string;
  /** False: nothing was seen from the phone app since the number was connected. */
  seen: boolean;
  days: number;
  level: 'ok' | 'warn' | 'danger';
}

type ActivityRow = { phone_app_last_seen_at?: Date | null; coexistence_onboarded_at: Date };

/** Where the count starts: the last activity or the connection, whichever is later. */
export function phoneAppAnchor(row: ActivityRow): Date {
  const seen = row.phone_app_last_seen_at;
  return seen && seen.getTime() > row.coexistence_onboarded_at.getTime() ? seen : row.coexistence_onboarded_at;
}

/** Whole days since `anchor`, never negative. */
export function inactiveDays(anchor: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - anchor.getTime()) / DAY_MS));
}

/** The highest stage reached, or null before day 10 and from day 14 (still connected then: our view is incomplete). */
export function inactivityStage(days: number): PhoneAppStage | null {
  if (days >= PHONE_APP_DEADLINE_DAYS) return null;
  return [...PHONE_APP_WARN_DAYS].reverse().find((stage) => days >= stage) ?? null;
}

/** What Settings shows: amber from day 10, red on day 13, plain from day 14 (as in inactivityStage, no alarm then). */
export function phoneAppActivity(row: ActivityRow, now: Date = new Date()): PhoneAppActivity {
  const anchor = phoneAppAnchor(row);
  const days = inactiveDays(anchor, now);
  const stage = inactivityStage(days);
  return {
    last_seen_at: anchor.toISOString(),
    seen: !!row.phone_app_last_seen_at && anchor === row.phone_app_last_seen_at,
    days,
    level: stage === 13 ? 'danger' : stage ? 'warn' : 'ok',
  };
}
