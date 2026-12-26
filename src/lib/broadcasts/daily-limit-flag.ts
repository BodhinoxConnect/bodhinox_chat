/**
 * Switch for a number's own daily limit of campaign messages (backlog 79). Off unless exactly "true". Also the parts the
 * browser needs (no server imports here); the rest is lib/broadcasts/daily-limit.
 *
 * CAMPAIGN_DAILY_LIMIT_ENABLED (web and worker, worker first). On the worker every WhatsApp campaign message is then checked
 * once more right before it is sent and counted per number and day; at the limit the campaign waits for the next day. On the
 * web admins can set the limit. There is no build variable: the pages ask GET /api/broadcasts/daily-limit.
 * Turned off later, a limit that is set stays in force until an admin removes it (the setting stays on the page until then),
 * and a waiting campaign goes on at its time. So switching off never sends to everyone at once.
 */
export function campaignDailyLimitEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_DAILY_LIMIT_ENABLED === 'true';
}

/** The same range as the database check. */
export const DAILY_LIMIT_RANGE = { min: 1, max: 1_000_000 } as const;
/** A campaign that needs more days than this is refused. */
export const MAX_CAMPAIGN_DAYS = 30;

/** How many calendar days a campaign needs, today included when there is still room today. */
export function campaignDays(people: number, perDay: number, usedToday: number): number {
  const first = Math.max(0, perDay - usedToday);
  return people <= first ? 1 : 1 + Math.ceil((people - first) / perDay);
}

/** GET /api/broadcasts/daily-limit: one number of the workspace. */
export interface NumberDailyLimit {
  id: string;
  name: string | null;
  phone: string | null;
  per_day: number | null;
  used_today: number;
  /** Meta's limit of people in 24 hours for this number; null when unknown or unlimited. */
  meta_per_day: number | null;
}
