// Date words for the contacts pages: "Today", "Yesterday", a weekday within
// the week, else a short date (the year only when it is not this year).
// Days and times are those of the workspace time zone.

import { dayInZone } from '@/lib/time/workspace-time';
import { initials } from '@/lib/ui/avatar-tone';
import { safeName } from '@/lib/ui/bidi';

type Translate = (key: string, values?: Record<string, string | number>) => string;

const DAY = 86_400_000;

/** The instant's calendar day in the zone, as UTC midnight milliseconds (for day arithmetic). */
function dayNumber(d: Date, timeZone: string): number {
  return Date.parse(`${dayInZone(d, timeZone)}T00:00:00Z`);
}

function fmt(at: Date, locale: string, timeZone: string, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(at);
}

/** When a contact was last active, as the table and the profile show it. */
export function formatLastSeen(iso: string, locale: string, timeZone: string, t: Translate, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const days = Math.round((dayNumber(now, timeZone) - dayNumber(at, timeZone)) / DAY);
  if (days <= 0) return t('dates.today');
  if (days === 1) return t('dates.yesterday');
  if (days < 7) return fmt(at, locale, timeZone, { weekday: 'short' });
  const sameYear = dayInZone(at, timeZone).slice(0, 4) === dayInZone(now, timeZone).slice(0, 4);
  return fmt(at, locale, timeZone, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** A date and time for the timeline and notes ("Today, 2:45 PM", "12 Oct 2026, 9:10 AM"). */
export function formatWhen(iso: string, locale: string, timeZone: string, t: Translate, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const time = fmt(at, locale, timeZone, { hour: 'numeric', minute: '2-digit' });
  return t('dates.at', { day: formatLastSeen(iso, locale, timeZone, t, now), time });
}

/** A date for "Added on" ("12 Oct 2026"). */
export function formatDay(iso: string, locale: string, timeZone: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : fmt(at, locale, timeZone, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** A contact's name for a row's label: without hidden direction characters, else the number or Instagram name. */
export const contactLabel = (c: { name?: string | null; phone?: string | null; instagram_username?: string | null }): string =>
  safeName(c.name) || c.phone || c.instagram_username || '';

/** The letters in a contact's avatar, from the same cleaned name. */
export const contactInitials = (c: { name?: string | null }): string => initials(safeName(c.name));
