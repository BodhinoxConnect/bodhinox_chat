/** The question a card asks and the answer it gets. Pure types, shared by the server, the browser and tests. */

import type { Channel } from '@/lib/analytics/insights';
import type { GroupId, MeasureId } from './catalogue';

export interface ExploreFilter {
  group: GroupId;
  keys: string[];
}

export interface ExploreQuery {
  /** The card's id, echoed back. */
  id: string;
  measures: MeasureId[];
  group: GroupId;
  split: GroupId | null;
  channel: Channel | null;
  /** Keep only these values. Every filter has to hold. */
  where: ExploreFilter[];
  /** Add the usual range and the days ahead (one additive figure by day, no split). */
  outlook: boolean;
}

export interface ExploreColumn {
  key: string;
  measure: MeasureId;
  /** The part of the split this column holds: a fixed key, or 'none'. */
  part: string | null;
}

export interface ExploreRow {
  /** Time: YYYY-MM-DD (day; the Monday of a week; the 1st of a month) or YYYY-MM-DDTHH. Hour: '00'-'23'. Weekday: '1' (Monday) to '7'. Else an id or a fixed word; 'none' = not known. */
  key: string;
  /** A name people gave (member, label, product, campaign). Fixed words have none: the browser translates them. */
  name?: string;
  /** One value per column; null = nothing to measure. */
  values: (number | null)[];
}

export interface Outlook {
  /** The usual range of each day shown, from the same weekday in the weeks before. */
  band: { key: string; low: number; high: number }[];
  /** Days of the period outside their usual range. */
  odd: { key: string; value: number; low: number; high: number }[];
  /** The days after the period, as an estimate. */
  next: { key: string; value: number; low: number; high: number }[];
}

export interface ExploreAnswer {
  id: string;
  /** locked = not in the plan; role = the member may not see it; off = the feature is not switched on. */
  status: 'ok' | 'locked' | 'role' | 'off' | 'error';
  columns: ExploreColumn[];
  rows: ExploreRow[];
  totals: (number | null)[];
  /** The period before: aligned with `rows` (by position for time, by key otherwise). Null when not asked for. */
  previous: (number | null)[][] | null;
  previousTotals: (number | null)[] | null;
  /** Money is in this currency, in minor units. */
  currency: string | null;
  /** Money in other currencies exists and is left out (never added up). */
  otherCurrencies: boolean;
  /** More groups exist than the rows returned. */
  more: boolean;
  outlook: Outlook | null;
}
