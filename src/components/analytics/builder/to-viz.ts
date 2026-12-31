// A card's answer turned into what every chart type draws: columns with their colours, rows in the order shown, and the
// outlook. Pure: used by the browser and by tests.

import { addsUp, MEASURES, isTimeGroup, type GroupId, type MeasureId } from '@/lib/analytics/explore/catalogue';
import { calcAdds, calcUnit, calcValue, type Calc } from '@/lib/analytics/explore/calc';
import type { DashboardCard } from '@/lib/analytics/explore/dashboard';
import type { ExploreAnswer } from '@/lib/analytics/explore/types';
import { addRest, foldRows, VIZ_COLORS, type VizColumn, type VizData, type VizRow, type VizShape, type VizUnit } from '@/lib/analytics/viz';

export interface VizWords {
  value(group: GroupId, row: { key: string; name?: string }, range: { days: number } | null): { label: string; long: string };
  measure(id: MeasureId): string;
  calc(calc: Pick<Calc, 'op' | 'a' | 'b'>): string;
  part(group: GroupId, key: string): string;
  other: string;
}

/** The stored words of the groupings that have a fixed list, in the order their parts are shown. 'none' is apart. */
export const FIXED_VALUES: Partial<Record<GroupId, readonly string[]>> = {
  channel: ['whatsapp', 'instagram', 'webchat', 'messenger'],
  orderSource: ['whatsapp', 'storefront', 'ai', 'shopify', 'woocommerce', 'manual'],
  marketing: ['referral', 'ad', 'campaign'],
  buyer: ['new', 'returning'],
  payment: ['online', 'cod'],
  dealStatus: ['open', 'won', 'lost'],
  callDirection: ['inbound', 'outbound'],
  callStatus: ['answered', 'ringing', 'dialing', 'missed', 'rejected', 'failed', 'unknown'],
  bookingStatus: ['confirmed', 'completed', 'held', 'no_show', 'cancelled', 'expired'],
  bookingSource: ['staff', 'public', 'flow'],
  runStatus: ['active', 'completed', 'handed_off', 'paused_by_agent', 'timed_out', 'failed', 'cancelled'],
  aiOutcome: ['replied', 'handed_off', 'skipped', 'error'],
};

/** What one time key stands for. The same rule as the server: hours for one day, weeks past 90 days. */
export function bucketOf(group: GroupId, key: string, days?: number): 'hour' | 'day' | 'week' | 'month' {
  if (key.includes('T')) return 'hour';
  if (group === 'week' || group === 'month') return group;
  return group === 'time' && days !== undefined && days > 90 ? 'week' : 'day';
}

const CHANNEL_COLORS: Record<string, string> = { whatsapp: 'var(--viz-whatsapp)', instagram: 'var(--viz-instagram)', webchat: 'var(--chart-2)', messenger: 'var(--viz-messenger)' };
const MUTED = 'var(--muted-foreground)';
const PART_KINDS: readonly string[] = ['pie', 'donut', 'treemap'];

/** Channels keep their colour and 'none' is grey, in every chart; null for the rest. */
const ownColor = (group: GroupId | null, key: string | null): string | null =>
  key === 'none' ? MUTED : group === 'channel' && key ? CHANNEL_COLORS[key] ?? null : null;

export function toViz(card: DashboardCard, answer: ExploreAnswer, words: VizWords, days?: number,
  /** The marks that filter the page: the others step back. */ picked?: readonly string[]): { data: VizData; shape: VizShape } {
  const range = days === undefined ? null : { days };
  const time = isTimeGroup(card.group);

  // Parts in their fixed order, unknown ones next, 'none' last. One order for every list that has a value per column.
  const fixed = (card.split && FIXED_VALUES[card.split]) || [];
  const rank = (part: string | null) => part === null ? 0 : part === 'none' ? fixed.length + 1 : fixed.includes(part) ? fixed.indexOf(part) : fixed.length;
  const order = answer.columns.map((_, i) => i).sort((a, b) => rank(answer.columns[a].part) - rank(answer.columns[b].part));
  const calc = !card.split && card.calc && calcUnit(card.calc) ? card.calc : null;
  const [first, second] = calc ? [calc.a, calc.b].map((m) => answer.columns.findIndex((c) => c.measure === m)) : [-1, -1];
  // The worked out figure stands behind the ones it is made of, or in their place.
  const pick = (values: (number | null)[]) => {
    const own = order.map((i) => values[i] ?? null);
    if (!calc) return own;
    const result = calcValue(calc.op, values[first] ?? null, values[second] ?? null);
    return calc.only ? [result] : [...own, result];
  };

  // The first figure, or the first part of the list, takes the card's colour; the next ones walk on from there. A part
  // is coloured by its place in the list, not among the columns, so it keeps its colour when another is missing.
  const start = card.color ?? 1;
  const colorAt = (at: number) => at ? VIZ_COLORS[(start + at - 1) % VIZ_COLORS.length] : card.color ? `var(--viz-${card.color})` : 'var(--primary)';
  const columns: VizColumn[] = calc?.only ? [] : order.map((i, at) => {
    const { key, measure, part } = answer.columns[i];
    const def = MEASURES[measure];
    return {
      key,
      name: part === null || !card.split ? words.measure(measure) : words.part(card.split, part),
      unit: def.unit,
      additive: addsUp(measure, card.group),
      color: ownColor(card.split, part) ?? colorAt(part !== null && fixed.includes(part) ? fixed.indexOf(part) : at),
      ...(def.better === 'down' && { lowerIsBetter: true }),
    };
  });
  if (calc) columns.push({
    key: 'calc', name: words.calc(calc), unit: calcUnit(calc)!, color: colorAt(columns.length),
    additive: calcAdds(calc) && addsUp(calc.a, card.group) && addsUp(calc.b, card.group),
  });

  let rows: VizRow[] = answer.rows.map((row) => {
    const { label, long } = words.value(card.group, row, range);
    return { key: row.key, label, long, values: pick(row.values) };
  });

  // Before small groups are folded into one, which could hide it.
  const negative = rows.some((r) => r.values.some((v) => v != null && v < 0));

  if (!time && columns.length) {
    const slots = card.group === 'hour' || card.group === 'weekday';
    const parts = PART_KINDS.includes(card.kind);
    // Slots stay in their order and whole, except where they are the parts of a round chart.
    if (!slots || parts) {
      // Split columns are ranked by their sum, so it goes in front for folding and comes off again.
      const score = (row: VizRow) => (card.split ? row.values.reduce<number>((sum, v) => sum + (v ?? 0), 0) : row.values[0]) ?? -Infinity;
      // The map has room for every state.
      const keep = card.kind === 'map' && card.group === 'state' ? Infinity : parts ? Math.min(card.limit, VIZ_COLORS.length) : card.limit;
      const ranked = [...rows].sort((a, b) => score(b) - score(a));
      rows = columns.every((c) => c.additive)
        ? foldRows(ranked.map((r) => ({ ...r, values: [score(r), ...r.values] })), keep, words.other).map((r) => ({ ...r, values: r.values.slice(1) }))
        : ranked.slice(0, keep);
      if (answer.more && columns.every((c) => c.additive)) rows = addRest(rows, pick(answer.totals), words.other);
      if (card.sort === 'name') {
        const last = (r: VizRow) => (r.key === 'other' ? 2 : r.key === 'none' ? 1 : 0);
        rows.sort((a, b) => last(a) - last(b) || a.label.localeCompare(b.label));
      }
    }
    // Bars of one figure share its colour; the parts of a whole need one each.
    if (columns.length === 1) {
      let next = start - 1;
      rows = rows.map((r) => {
        const color = r.color ?? ownColor(card.group, r.key) ?? (parts ? VIZ_COLORS[next++ % VIZ_COLORS.length] : undefined);
        return { ...r, color: picked && !picked.includes(r.key) ? `color-mix(in srgb, ${color ?? columns[0].color} 30%, transparent)` : color };
      });
    }
  }

  const data: VizData = { columns, rows, time, totals: pick(answer.totals) };
  if (card.compare) {
    if (time && answer.previous) data.previous = answer.previous.map(pick);
    if (answer.previousTotals) data.previousTotals = pick(answer.previousTotals);
  }
  if (time && card.outlook && answer.outlook) {
    const { band, odd, next } = answer.outlook;
    const usual = new Map(band.map((d) => [d.key, d]));
    const strange = new Set(odd.map((d) => d.key));
    data.outlook = {
      low: rows.map((r) => usual.get(r.key)?.low ?? null),
      high: rows.map((r) => usual.get(r.key)?.high ?? null),
      odd: rows.flatMap((r, i) => (strange.has(r.key) ? [i] : [])),
      next: next.map((d) => ({ ...words.value('day', { key: d.key }, range), value: d.value, low: d.low, high: d.high })),
    };
  }

  return {
    data,
    shape: {
      time,
      daily: time && (rows.length ? bucketOf(card.group, rows[0].key, days) === 'day' : card.group === 'time' || card.group === 'day'),
      rows: rows.length,
      // A split with one part left still counts as several, as it does when the card is saved (shapeOf).
      columns: (card.split && columns.length === 1 ? [columns[0], columns[0]] : columns).map(({ unit, additive }) => ({ unit, additive })),
      split: card.split !== null,
      states: card.group === 'state',
      ...(negative && { negative }),
    },
  };
}

/** The chart as a table to download. The first column has no heading: the data does not name its grouping. */
export function toCsvRows(data: VizData, format: (v: number | null, unit: VizUnit) => string): { columns: string[]; rows: string[][] } {
  return {
    columns: ['', ...data.columns.map((c) => c.name)],
    rows: data.rows.map((r) => [r.long ?? r.label, ...data.columns.map((c, i) => format(r.values[i] ?? null, c.unit))]),
  };
}
