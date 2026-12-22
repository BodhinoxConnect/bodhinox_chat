// The filters of a question ("only WhatsApp", "only this product"). A filter names a grouping of the catalogue and the keys
// to keep, exactly as the rows of an answer carry them. Keys are checked by the form of their grouping and always bound, never
// written into a statement.

import { AnalyticsInputError } from '../queries';
import { addDays, weekStart, type AnalyticsRange } from '../range';
import { clash, DAY_FILTERS, filtersFor, isGroup, MAX_FILTER_KEYS, MAX_FILTERS, type GroupId, type MeasureId } from './catalogue';
import type { ExploreFilter } from './types';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|none)$/;
const META_ID = /^[\w-]{1,64}$/;
const WORD = /^[a-z_]{1,40}$/;
/** Names people typed: anything but control characters. */
const TEXT = /^[^\u0000-\u001f\u007f]{1,210}$/;

/** What a key of each grouping looks like (ExploreRow.key). */
export const KEY_FORMS: Record<Exclude<GroupId, 'time'> | 'clock', RegExp> = {
  clock: /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3])$/,
  day: DAY, week: DAY, month: /^\d{4}-(0[1-9]|1[0-2])-01$/, hour: /^([01]\d|2[0-3])$/, weekday: /^[1-7]$/,
  channel: /^(whatsapp|instagram|webchat)$/,
  member: ID, label: ID, tag: ID, pipeline: ID, service: ID, flow: ID, campaign: ID,
  adCampaign: META_ID, ad: META_ID,
  orderSource: WORD, marketing: WORD, buyer: WORD, payment: WORD, dealStatus: WORD, callDirection: WORD, callStatus: WORD,
  bookingStatus: WORD, bookingSource: WORD, runStatus: WORD, aiOutcome: WORD,
  product: TEXT, state: TEXT, utmSource: TEXT,
};

/** The filters of one question, checked. The error never repeats what was sent. */
export function parseWhere(value: unknown, measures: readonly MeasureId[], group: GroupId): ExploreFilter[] {
  if (!Array.isArray(value) || value.length > MAX_FILTERS) throw new AnalyticsInputError('Invalid filters');
  const allowed = filtersFor(measures, group);
  const seen = new Set<GroupId>();
  return value.map((entry: unknown): ExploreFilter => {
    const { group: by, keys } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    if (!isGroup(by) || by === 'time' || !allowed.includes(by) || seen.has(by) || [...seen].some((g) => clash(g, by))) throw new AnalyticsInputError('Invalid filters');
    seen.add(by);
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_FILTER_KEYS || new Set(keys).size !== keys.length
      || !keys.every((key) => typeof key === 'string' && KEY_FORMS[by].test(key))) throw new AnalyticsInputError('Invalid filters');
    return { group: by, keys: keys as string[] };
  });
}

export const picksDays = (where: readonly ExploreFilter[]) => where.some((f) => DAY_FILTERS.includes(f.group));
/** One day, week or month was picked. The period before has no such day, so there is nothing to compare with. */
export const picksDates = (where: readonly ExploreFilter[]) => where.some((f) => f.group !== 'weekday' && DAY_FILTERS.includes(f.group));

const isoWeekday = (day: string) => String(((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7) + 1);

/** The key of a day in a grouping of days. */
export function dayKey(group: string, day: string): string {
  switch (group) {
    case 'week': return weekStart(day);
    case 'month': return `${day.slice(0, 7)}-01`;
    case 'weekday': return isoWeekday(day);
    default: return day;
  }
}

/** The days of the period that the filters leave. */
export function daysLeft(range: Pick<AnalyticsRange, 'startDay' | 'endDay'>, where: readonly ExploreFilter[]): string[] {
  const days: string[] = [];
  const picks = where.filter((f) => DAY_FILTERS.includes(f.group));
  for (let day = range.startDay; day <= range.endDay; day = addDays(day, 1))
    if (picks.every((f) => f.keys.includes(dayKey(f.group, day)))) days.push(day);
  return days;
}
