/**
 * What a chart on a custom dashboard is drawn from, and which chart types fit it. Pure: used by the browser and by tests.
 * One set of rows can be drawn as any type that fits, so changing the type never asks the server again.
 */

/** Money is in minor units, durations in seconds, percent as 0-100, ratio as a plain factor (2.4 = "2.4×"). */
export type VizUnit = 'count' | 'money' | 'duration' | 'percent' | 'ratio';

export interface VizColumn {
  key: string;
  name: string;
  unit: VizUnit;
  /** A CSS colour. It belongs to the column in every chart type. */
  color: string;
  /** Rows add up to the whole (counts, money). A median, a rate or a distinct count does not. */
  additive: boolean;
  /** A fall is good news (reply time, failures, cost per lead). */
  lowerIsBetter?: boolean;
}

export interface VizRow {
  key: string;
  label: string;
  /** Full name for tooltips and tables (defaults to label). */
  long?: string;
  /** One value per column; null = nothing to measure. */
  values: (number | null)[];
  /** Colour of the row where rows are the parts (pie, donut, treemap). */
  color?: string;
}

export interface VizData {
  columns: VizColumn[];
  rows: VizRow[];
  /** Rows are points in time, in order. */
  time: boolean;
  /** Per column over the whole period, computed by the server (never a sum of medians). */
  totals: (number | null)[];
  /** The same points one period earlier, per row then per column (time only). */
  previous?: (number | null)[][];
  previousTotals?: (number | null)[];
  /** The usual range of each row and the days ahead, for one figure over time. */
  outlook?: { low: (number | null)[]; high: (number | null)[]; odd: number[]; next: { label: string; long?: string; value: number; low: number; high: number }[] };
}

export const VIZ_KINDS = [
  'number', 'gauge', 'line', 'area', 'columns', 'stacked', 'combo', 'bars', 'stackedBars', 'pie', 'donut', 'treemap', 'map', 'funnel', 'waterfall', 'ribbon', 'radar', 'scatter',
  'calendar', 'table',
] as const;
export type VizKind = (typeof VIZ_KINDS)[number];

/** Why a type cannot show this data; null = it fits. Each value is a message key under Analytics.builder.misfit. */
export type VizMisfit = 'needsTime' | 'needsGroups' | 'needsOneFigure' | 'needsTwoFigures' | 'needsParts' | 'needsThreeGroups' | 'needsDays' | 'oneUnit' | 'needsSplit' | 'needsMoreFigures' | 'needsPositive' | 'needsStates';

export interface VizShape {
  time: boolean;
  /** Rows are single days. */
  daily: boolean;
  rows: number;
  columns: { unit: VizUnit; additive: boolean }[];
  /** Columns are the parts of one figure (split by a second grouping). */
  split: boolean;
  /** Some figure is below zero. */
  negative?: boolean;
  /** Rows are states of a country. */
  states?: boolean;
}

export function misfit(kind: VizKind, s: VizShape): VizMisfit | null {
  const one = s.columns.length === 1;
  const sameUnit = s.columns.every((c) => c.unit === s.columns[0]?.unit);
  switch (kind) {
    case 'table': return null;
    case 'number': return s.split ? 'needsOneFigure' : null;
    case 'gauge': return one ? null : 'needsOneFigure';
    case 'line':
    case 'area': return !s.time ? 'needsTime' : sameUnit ? null : 'oneUnit';
    case 'columns':
    case 'bars': return sameUnit ? null : 'oneUnit';
    case 'stackedBars':
    // One part is enough: a filter may leave a split with a single one.
    case 'stacked': return s.split ? (s.columns.every((c) => c.additive) ? null : 'needsParts') : one ? 'needsTwoFigures' : 'needsParts';
    // Columns for the first figure, lines for the others. Two units get a plot each: a chart never has two scales.
    case 'combo': return s.split || s.columns.length < 2 ? 'needsMoreFigures' : null;
    case 'waterfall': return !one ? 'needsOneFigure' : s.columns[0].additive ? null : 'needsParts';
    case 'ribbon': return !s.time ? 'needsTime' : !s.split ? 'needsSplit' : null;
    case 'pie':
    case 'donut':
    case 'treemap': return !one ? 'needsOneFigure' : s.time ? 'needsGroups' : !s.columns[0].additive ? 'needsParts' : s.negative ? 'needsPositive' : null;
    case 'map': return !s.states ? 'needsStates' : !one ? 'needsOneFigure' : s.negative ? 'needsPositive' : null;
    case 'funnel': return !one ? 'needsOneFigure' : s.time ? 'needsGroups' : s.negative ? 'needsPositive' : null;
    case 'radar': return s.time ? 'needsGroups' : !sameUnit ? 'oneUnit' : s.rows >= 3 ? null : 'needsThreeGroups';
    case 'scatter': return s.split || s.columns.length !== 2 ? 'needsTwoFigures' : null;
    case 'calendar': return !one ? 'needsOneFigure' : s.daily ? null : 'needsDays';
  }
}

/** The type to show when the chosen one no longer fits. */
export function bestKind(s: VizShape): VizKind {
  const order: VizKind[] = s.time ? ['line', 'columns', 'combo', 'table'] : ['bars', 'scatter', 'combo', 'table'];
  return order.find((k) => !misfit(k, s)) ?? 'table';
}

/** Keeps the largest rows and folds the rest into one, so a chart never needs more colours than it has. Additive columns only. */
export function foldRows(rows: VizRow[], keep: number, other: string): VizRow[] {
  if (rows.length <= keep + 1) return rows;
  const sorted = [...rows].sort((a, b) => (b.values[0] ?? 0) - (a.values[0] ?? 0));
  const rest = sorted.slice(keep);
  return [...sorted.slice(0, keep), {
    key: 'other', label: other, color: 'var(--muted-foreground)',
    values: rows[0].values.map((_, i) => rest.reduce((sum, r) => sum + (r.values[i] ?? 0), 0)),
  }];
}

/** Adds what the totals hold beyond the rows (groups past the end of the list) to "Other". Additive columns only. */
export function addRest(rows: VizRow[], totals: (number | null)[], other: string): VizRow[] {
  const rest = totals.map((total, i) => (total ?? 0) - rows.reduce((sum, r) => sum + (r.values[i] ?? 0), 0));
  if (!rest.some(Boolean)) return rows;
  const last = rows.find((r) => r.key === 'other') ?? { key: 'other', label: other, color: 'var(--muted-foreground)', values: rest.map(() => 0) };
  return [...rows.filter((r) => r !== last), { ...last, values: last.values.map((v, i) => (v ?? 0) + rest[i]) }];
}

/** The colour of a figure below zero: one that the figure itself does not wear. */
export const fallColor = (own: string) => (own === 'var(--viz-4)' ? 'var(--viz-1)' : 'var(--viz-4)');

/** Colours for parts that have none of their own, in a fixed order. More than eight parts fold into "Other" first. */
export const VIZ_COLORS = Array.from({ length: 8 }, (_, i) => `var(--viz-${i + 1})`);
