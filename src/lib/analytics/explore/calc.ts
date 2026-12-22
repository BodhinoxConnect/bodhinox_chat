/** A figure worked out from two others ("Ad spend ÷ Orders"), and the lines drawn over a chart. Pure: worked out from what the server answered. */

import type { VizData, VizUnit } from '@/lib/analytics/viz';
import { MEASURES, type MeasureId } from './catalogue';

export const CALC_OPS = ['minus', 'plus', 'divide', 'percent'] as const;
export type CalcOp = (typeof CALC_OPS)[number];

export interface Calc {
  op: CalcOp;
  /** Both are figures of the card. */
  a: MeasureId;
  b: MeasureId;
  /** Show only the result, not the figures it is made of. */
  only: boolean;
}

export const CALC_SIGNS: Record<CalcOp, string> = { minus: '−', plus: '+', divide: '÷', percent: '%' };

/** What the result is counted in; null when the two cannot be put together this way. */
export function calcUnit({ op, a, b }: Pick<Calc, 'op' | 'a' | 'b'>): VizUnit | null {
  const [x, y] = [MEASURES[a], MEASURES[b]];
  // A rate of a rate says nothing a reader could use.
  if (a === b || [x.unit, y.unit].some((u) => u === 'percent' || u === 'ratio')) return null;
  switch (op) {
    // The sum of two medians is not the median of anything.
    case 'plus': return x.unit === y.unit && x.additive && y.additive ? x.unit : null;
    case 'minus': return x.unit === y.unit ? x.unit : null;
    case 'percent': return x.unit === y.unit ? 'percent' : null;
    case 'divide': return x.unit === y.unit ? 'ratio' : y.unit === 'count' ? x.unit : null;
  }
}

/** Every sum the chosen figures allow, each in both directions where that differs. */
export function calcsFor(measures: readonly MeasureId[]): Pick<Calc, 'op' | 'a' | 'b'>[] {
  return measures.flatMap((a, i) => measures.flatMap((b, j) =>
    CALC_OPS.filter((op) => i !== j && (op !== 'plus' || i < j) && calcUnit({ op, a, b }) !== null).map((op) => ({ op, a, b }))));
}

/** The result for one point or for the whole period. Always from the two figures at that level, never from other results. */
export function calcValue(op: CalcOp, a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  if (op === 'minus') return a - b;
  if (op === 'plus') return a + b;
  if (!b) return null;
  return op === 'percent' ? Math.round((a / b) * 1000) / 10 : a / b;
}

/** Only a sum or a difference of figures that add up adds up itself. */
export const calcAdds = ({ op, a, b }: Calc) => (op === 'plus' || op === 'minus') && MEASURES[a].additive && MEASURES[b].additive;

export const LINE_KINDS = ['average', 'median', 'highest', 'lowest', 'trend'] as const;
export type LineKind = (typeof LINE_KINDS)[number];

export interface VizLine {
  kind: LineKind;
  /** One value per row: a level repeats it, a trend walks. */
  values: number[];
}

/** The lines asked for, over the first figure. The average of a rate or a median (never of a count) is the figure of the whole period, not of its points. */
export function linesOf(data: Pick<VizData, 'rows' | 'columns' | 'totals'>, kinds: readonly LineKind[]): VizLine[] {
  const points = data.rows.flatMap((row, i) => (row.values[0] == null ? [] : [{ i, v: row.values[0] }]));
  if (points.length < 2) return [];
  const sorted = points.map((p) => p.v).sort((a, b) => a - b);
  const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
  const level = (kind: LineKind): number | null => {
    switch (kind) {
      case 'average': return data.columns[0].additive || data.columns[0].unit === 'count' ? mean(sorted) : data.totals[0] ?? null;
      case 'median': return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
      case 'highest': return sorted[sorted.length - 1];
      case 'lowest': return sorted[0];
      case 'trend': return null;
    }
  };
  return LINE_KINDS.filter((kind) => kinds.includes(kind)).flatMap((kind): VizLine[] => {
    if (kind === 'trend') {
      const x = mean(points.map((p) => p.i)), y = mean(points.map((p) => p.v));
      const slope = points.reduce((sum, p) => sum + (p.i - x) * (p.v - y), 0) / points.reduce((sum, p) => sum + (p.i - x) ** 2, 0);
      return [{ kind, values: data.rows.map((_, i) => y + slope * (i - x)) }];
    }
    const value = level(kind);
    return value === null ? [] : [{ kind, values: data.rows.map(() => value) }];
  });
}
