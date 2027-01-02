// The days and times of a number's own daily campaign limit (backlog 79), as the pages show them. Pure, with `now` passed in.
// The server decides (lib/broadcasts/daily-limit, create-campaign); this only says the same beforehand.
import { hhmmOf, localParts, zonedWallToUtc } from '@/lib/appointments/time';
import { campaignDays, MAX_CAMPAIGN_DAYS } from '@/lib/broadcasts/daily-limit-flag';
import type { SendTimePreview } from '@/lib/broadcasts/local-time-flag';
import type { DateStyle } from '@/lib/format/date';
import type { Broadcast } from '@/types';

type Translate = (key: string, values?: Record<string, string | number>) => string;

const DAY_MS = 86_400_000;
/** Without a window of its own a campaign goes on at 09:00 (NEXT_DAY_HOURS in lib/broadcasts/send-window). */
const NEXT_DAY_START = 9 * 60;

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** True while a sending campaign waits (for the next day, or for its next people's time) and goes on by itself. */
export const waitsForNextDay = (b: Pick<Broadcast, 'status' | 'waiting_until'>, now = new Date()): boolean =>
  b.status === 'sending' && !!b.waiting_until && new Date(b.waiting_until) > now;

/** Whether "Go on now" can do anything: people who wait for their own time (backlog 92), or whose Instagram account is limited (backlog 262), are never sent to before it. */
export const canGoOnNow = (b: Pick<Broadcast, 'status' | 'waiting_until' | 'waiting_reason' | 'channel'>): boolean =>
  waitsForNextDay(b) && b.waiting_reason !== 'local_time' && b.channel !== 'instagram';

/** "Goes on tomorrow at 09:00", by the workspace's calendar. `t` is Campaigns.dailyLimit, `format` useWorkspaceTime().formatDate. */
export function goesOnText(until: string, t: Translate, timeZone: string, format: (value: string, style: DateStyle) => string, now = new Date()): string {
  const day = localParts(new Date(until), timeZone).date;
  const today = localParts(now, timeZone).date;
  const time = format(until, 'time');
  if (day === today) return t('waitsToday', { time });
  if (day === addDays(today, 1)) return t('waitsTomorrow', { time });
  return t('waitsOn', { date: format(until, 'date'), time });
}

/** When a waiting campaign goes on, or (backlog 92) tries again after it could not send. `tst` is Campaigns.sendTime. */
export const waitText = (b: Pick<Broadcast, 'waiting_reason'>, until: string, tl: Translate, tst: Translate, timeZone: string, format: (value: string, style: DateStyle) => string): string =>
  b.waiting_reason === 'retry' ? tst('nextTry', { when: format(until, 'datetime') }) : goesOnText(until, tl, timeZone, format);

export interface DailyLimitPlan {
  days: number;
  /** Creation refuses it: more than 30 days, or an offer that ends before the last one. */
  refusal: 'tooLong' | 'offerTooEarly' | null;
}

/** How a campaign is spread by its number's own limit, by the rules of assertFitsDailyLimit. */
export function dailyLimitPlan({ people, own, start, windowStart, timeZone, offerEnds, times = null, now = new Date() }: {
  people: number;
  /** `usedToday` is of the day of `now`. */
  own: { perDay: number; usedToday: number };
  start: Date;
  /** Minutes after midnight; null without a send window. */
  windowStart: number | null;
  timeZone: string;
  /** When the offer has to be over for the people sent to last, in epoch milliseconds. */
  offerEnds: number[];
  /** With a time per person (backlog 92) the last ones can be a day later. */
  times?: SendTimePreview | null;
  now?: Date;
}): DailyLimitPlan {
  const first = localParts(start, timeZone).date;
  const sendingDays = campaignDays(people, own.perDay, first === localParts(now, timeZone).date ? own.usedToday : 0);
  const days = sendingDays + (times?.extraDays ?? 0);
  if (days > MAX_CAMPAIGN_DAYS) return { days, refusal: 'tooLong' };
  if (times) return { days, refusal: offerEnds.some((end) => end <= Date.parse(times.lastAt) + (sendingDays - 1) * DAY_MS) ? 'offerTooEarly' : null };
  if (days === 1) return { days, refusal: null };
  const last = zonedWallToUtc(addDays(first, days - 1), hhmmOf(windowStart ?? NEXT_DAY_START), timeZone);
  return { days, refusal: last && offerEnds.some((end) => end <= last.getTime()) ? 'offerTooEarly' : null };
}
