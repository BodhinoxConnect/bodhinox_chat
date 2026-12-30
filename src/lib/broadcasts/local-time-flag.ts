/**
 * A campaign that reaches each person at a time of day where they are (backlog 92): the switch and what the wizard needs (no
 * server imports here); the rest is lib/broadcasts/local-time.
 *
 * CAMPAIGN_LOCAL_TIME_ENABLED (web and worker): exactly "true". There is no build variable: the wizard asks
 * GET /api/broadcasts/personalise. Off: the wizard shows nothing new, a create request with these settings is refused and drafts
 * drop them. Turned off later, a campaign that has them keeps them (broadcasts.send_time_mode decides, not the switch), so
 * switching off never sends to everyone at once.
 */
export function campaignLocalTimeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_LOCAL_TIME_ENABLED === 'true';
}

/** local: everybody at `start` where they are. best: at the hour they write to this business most, else at `start`. */
export const SEND_TIME_MODES = ['local', 'best'] as const;
export type SendTimeMode = (typeof SEND_TIME_MODES)[number];
/** `start` and `latest` in minutes after midnight where the person is; nobody gets it at or after `latest`. */
export interface SendTime { mode: SendTimeMode; start: number; latest: number }
export const DEFAULT_SEND_TIME: SendTime = { mode: 'local', start: 10 * 60, latest: 20 * 60 };
/** The least time between the two, the same as the database check. */
export const SEND_TIME_MIN_MINUTES = 60;
export const sendTimeValid = ({ start, latest }: Pick<SendTime, 'start' | 'latest'>): boolean => latest - start >= SEND_TIME_MIN_MINUTES;

/** Whether the workspace's quiet hours (minutes; they may span midnight) leave a moment between `start` and `latest`. */
export function quietHoursLeaveTime({ start, latest }: Pick<SendTime, 'start' | 'latest'>, quietStart: number, quietEnd: number): boolean {
  const quiet = quietStart < quietEnd ? start >= quietStart && start < quietEnd : start >= quietStart || start < quietEnd;
  return !quiet || (quietEnd > start && quietEnd < latest);
}

/** What the wizard says before sending; counts only. */
export interface SendTimePreview {
  /** People whose number does not tell their time zone; the workspace's is used. */
  unknownZone: number;
  /** People whose time is already over on the first day, so they get it the next day; null for best times, which are worked out later. */
  nextDay: number | null;
  /** How many calendar days of the workspace after the first day the last person's time can be. */
  extraDays: number;
  /** The last time somebody can get it, when nothing holds the campaign up. */
  lastAt: string;
}
