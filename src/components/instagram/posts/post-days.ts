// v3.3-e: the days of the post calendar, in the workspace time zone. Days are "YYYY-MM-DD" and months "YYYY-MM", so nothing here
// depends on the device's own zone.
import { addDays } from '@/lib/analytics/range';
import { dayInZone, isoToZonedInput, startOfDayInZone } from '@/lib/time/workspace-time';
import type { PostView } from './post-api';

export { addDays };

export function shiftMonth(month: string, by: number): string {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + by, 1)).toISOString().slice(0, 7);
}

/** The whole weeks a month is shown in; `weekStart` 0 is Sunday. */
export function monthDays(month: string, weekStart: number): string[] {
  const first = `${month}-01`;
  const start = addDays(first, -((new Date(`${first}T00:00:00Z`).getUTCDay() - weekStart + 7) % 7));
  const days: string[] = [];
  for (let day = start; day.slice(0, 7) <= month || days.length % 7; day = addDays(day, 1)) days.push(day);
  return days;
}

/** From midnight of the first day to midnight after the last one. */
export const daysRange = (days: readonly string[], timeZone: string) => ({
  from: startOfDayInZone(days[0], timeZone).toISOString(),
  to: startOfDayInZone(addDays(days[days.length - 1], 1), timeZone).toISOString(),
});

export const postMoment = (post: Pick<PostView, 'publishedAt' | 'scheduledAt'>): string | null => post.publishedAt ?? post.scheduledAt;

/** The posts of each day, in the order of their time. */
export function postsByDay(posts: readonly PostView[], timeZone: string): Map<string, PostView[]> {
  const byDay = new Map<string, PostView[]>();
  const time = (post: PostView) => new Date(postMoment(post)!).getTime();
  for (const post of posts.filter(postMoment).sort((a, b) => time(a) - time(b))) {
    const day = dayInZone(new Date(postMoment(post)!), timeZone);
    byDay.set(day, [...(byDay.get(day) ?? []), post]);
  }
  return byDay;
}

/** The same clock time on another day, as a date field's value. */
export const sameTimeOn = (day: string, at: string, timeZone: string): string => `${day}T${isoToZonedInput(at, timeZone).slice(11)}`;
