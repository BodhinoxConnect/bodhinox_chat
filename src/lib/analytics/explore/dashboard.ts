/** The shape of a member's own dashboard. Pure. */

import type { Channel } from '@/lib/analytics/insights';
import type { VizKind } from '@/lib/analytics/viz';
import type { Calc, LineKind } from './calc';
import type { GroupId, MeasureId } from './catalogue';
import type { Place } from './layout';

/** Ready widths on the 24 columns of layout.ts: a quarter, a third, a half, the whole row. Any other width comes from dragging. */
export const CARD_WIDTHS = { s: 6, m: 8, l: 12, xl: 24 } as const;
export type CardSize = keyof typeof CARD_WIDTHS;
/** Rows of a number, and of a chart. */
export const CARD_HEIGHTS = { number: 19, chart: 36 } as const;
export const CARD_LIMITS = [5, 8, 12, 25, 50] as const;

/** How the cells of a table are drawn. */
export const CELL_STYLES = ['plain', 'bars', 'heat'] as const;

/** Keeps only some values of a grouping. The names are for reading; the server is asked by key. */
export interface CardFilter {
  group: GroupId;
  values: { key: string; name: string }[];
  /** The chart whose mark was clicked to filter the page. */
  from?: string;
}

/** x, y, w and h are its place in the layout. */
export interface DashboardCard extends Place {
  id: string;
  /** Empty = named after its figures. */
  title: string;
  kind: VizKind;
  measures: MeasureId[];
  group: GroupId;
  split: GroupId | null;
  /** Write values on the chart. */
  values: boolean;
  legend: boolean;
  /** A goal for the first figure: minor units for money, seconds for durations, per cent for rates. */
  target: number | null;
  sort: 'value' | 'name';
  /** Groups shown before the rest folds into "Other". */
  limit: (typeof CARD_LIMITS)[number];
  compare: boolean;
  outlook: boolean;
  channel: Channel | null;
  /** 1-8 = the colour the first figure starts at (var(--viz-N)); null = the app's own. */
  color: number | null;
  /** A figure worked out from two of the card's own. */
  calc: Calc | null;
  /** Lines over the first figure. */
  lines: LineKind[];
  /** Stacked types as shares of 100%. */
  share: boolean;
  cells: (typeof CELL_STYLES)[number];
  /** The card's own filters, beside those of the page. */
  where: CardFilter[];
  /** A card of words instead of a chart; the title is its heading. Null for charts. */
  note: string | null;
}

export interface Dashboard {
  id: string;
  name: string;
  cards: DashboardCard[];
  /** Filters over every chart that knows their grouping. */
  where: CardFilter[];
  /** The colour of every chart without one of its own. */
  color: number | null;
  /** Charts cannot be moved, changed or removed by accident. */
  locked: boolean;
  updatedAt: string;
}

export const MAX_NOTE = 2000;
export const MAX_DASHBOARDS = 20;
export const MAX_DASHBOARD_CARDS = 24;
