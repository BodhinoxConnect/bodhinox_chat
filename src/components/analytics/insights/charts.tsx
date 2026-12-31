'use client';

/**
 * Small SVG charts for the analytics tabs: a line or grouped-bar chart over an
 * axis, a donut, a bar list and a 24-hour heatmap. Each chart is keyboard
 * readable: focus it and use the arrow keys (Home and End on a line chart) to
 * move through the values, which are read out by a polite live region and
 * shown in a tooltip. Colours come from the theme tokens.
 */

import Link from 'next/link';
import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { useAreaAccess } from '@/hooks/use-area';
import { cn } from '@/lib/utils';
import { usePercent } from './format';

export const CHART_COLORS = {
  primary: 'var(--primary)',
  secondary: 'var(--muted-foreground)',
  whatsapp: 'var(--viz-whatsapp)',
  instagram: 'var(--viz-instagram)',
  webchat: 'var(--chart-2)',
  messenger: 'var(--viz-messenger)',
  bad: 'var(--destructive)',
  soft: 'var(--chart-2)',
} as const;

/** The channels a split can hold; each keeps its colour in every chart. */
export type ChannelKey = 'whatsapp' | 'instagram' | 'webchat' | 'messenger';

/** Width of an element, kept current with a ResizeObserver. */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setWidth(Math.round(el.clientWidth));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** A round axis maximum at or above `value` (1, 2 or 5 times a power of ten, times 4 ticks). */
export function niceMax(value: number, integer = true): number {
  const raw = Math.max(integer ? 4 : 0.0001, value) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const m = raw / power;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * power * 4;
}

/** Steps a time axis may use, in seconds: 5 seconds up to 30 days. */
const TIME_STEPS = [5, 15, 30, 60, 120, 300, 600, 900, 1_800, 3_600, 7_200, 14_400, 21_600, 43_200, 86_400, 172_800, 432_000, 864_000, 2_592_000];

/** The axis maximum for durations: four steps a reader knows (5 minutes, 1 hour), never 23 minutes. */
export function niceDurationMax(seconds: number): number {
  return 4 * (TIME_STEPS.find((step) => step * 4 >= seconds) ?? Math.ceil(seconds / (4 * 2_592_000)) * 2_592_000);
}

/**
 * Where a duration axis stops. One wait of a few weeks would press every other day flat, so when the slowest value is
 * more than five times what nine in ten points stay under, the axis follows the rest and the chart marks the points above it.
 */
export function durationAxisMax(values: (number | null)[]): number {
  const known = values.filter((v): v is number => v != null).sort((a, b) => a - b);
  if (!known.length) return niceDurationMax(0);
  const most = known[Math.ceil(known.length * 0.9) - 1];
  const highest = known[known.length - 1];
  return niceDurationMax(known.length >= 8 && most > 0 && highest > most * 5 ? most * 1.25 : highest);
}

/** The values an axis names: four steps up from zero or, where a value is below it, round steps on both sides with zero as one of them. */
export function axisTicks(low: number, high: number, nice: (value: number) => number): number[] {
  if (low >= 0) {
    const max = nice(high);
    return [0, 1, 2, 3, 4].map((tick) => (max * tick) / 4);
  }
  const step = nice(high - low) / 4;
  const under = Math.ceil(-low / step);
  return Array.from({ length: under + Math.ceil(high / step) + 1 }, (_, i) => (i - under) * step);
}

/** Where a bar starts and how long it is, in percent of a row whose zero line has room for `low` before it. */
export function barSpan(value: number, low: number, high: number): { start: number; width: number } {
  const whole = high - low || 1;
  return { start: ((Math.min(0, value) - low) / whole) * 100, width: (Math.abs(value) / whole) * 100 };
}

/** The zero line of a row of bars that go both ways. Its parent is positioned. */
export function ZeroLine({ low, high }: { low: number; high: number }) {
  return <b className="absolute inset-y-0 w-px bg-muted-foreground" style={{ insetInlineStart: `${barSpan(0, low, high).start.toFixed(1)}%` }} />;
}

/** Each part as a percent of all parts at its point. A point with nothing to share is empty. */
export function sharesOf(parts: (number | null)[][]): (number | null)[][] {
  const sums = (parts[0] ?? []).map((_, i) => parts.reduce((sum, values) => sum + Math.max(0, values[i] ?? 0), 0));
  return parts.map((values) => values.map((v, i) => (v == null || !sums[i] ? null : (Math.max(0, v) / sums[i]) * 100)));
}

/** Runs of known points; a gap in the figures stays a gap in the line. */
function runs(values: (number | null)[]): number[][] {
  const out: number[][] = [];
  values.forEach((v, i) => {
    if (v == null) return;
    const last = out[out.length - 1];
    if (last && last[last.length - 1] === i - 1) last.push(i);
    else out.push([i]);
  });
  return out;
}

/** A smooth path through the points that never rises above or dips below them (monotone cubic). */
export function smoothPath(points: [number, number][]): string {
  const n = points.length;
  if (!n) return '';
  const at = ([x, y]: [number, number]) => `${x.toFixed(1)} ${y.toFixed(1)}`;
  if (n < 3) return points.map((p, i) => `${i ? 'L' : 'M'}${at(p)}`).join('');
  const slope = points.slice(1).map((p, i) => (p[1] - points[i][1]) / (p[0] - points[i][0]));
  const tangent = points.map((_, i) => {
    if (i === 0) return slope[0];
    if (i === n - 1) return slope[n - 2];
    const a = slope[i - 1], b = slope[i];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  let d = `M${at(points[0])}`;
  for (let i = 1; i < n; i++) {
    const h = (points[i][0] - points[i - 1][0]) / 3;
    d += `C${at([points[i - 1][0] + h, points[i - 1][1] + tangent[i - 1] * h])} ${at([points[i][0] - h, points[i][1] - tangent[i] * h])} ${at(points[i])}`;
  }
  return d;
}

/** A column standing on the axis, rounded only at its top; `down` hangs it from the axis, rounded at its foot. */
function column(x: number, y: number, w: number, h: number, round: boolean, down = false): string {
  const r = round ? Math.min(4, w / 2, h) : 0;
  if (down) return `M${x} ${y}V${y + h - r}Q${x} ${y + h} ${x + r} ${y + h}H${x + w - r}Q${x + w} ${y + h} ${x + w} ${y + h - r}V${y}Z`;
  return `M${x} ${y + h}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h}Z`;
}

export interface TipRow { color: string; name: string; value: string; dash?: boolean }

/** The floating label of a chart: `x` and `y` in pixels inside the chart's own positioned box. */
export function Tooltip({ x, y, width, title, rows, foot, pinned }: { x: number; y: number; width: number; title: string; rows: TipRow[]; foot?: string; pinned?: boolean }) {
  const w = Math.min(210, width);
  const left = Math.max(0, Math.min(x - w / 2, width - w));
  return (
    <div
      aria-hidden
      data-no-picture=""
      className="pointer-events-none absolute z-10 grid gap-0.5 rounded-xl border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
      style={{ left, top: pinned ? 0 : Math.max(0, y - 12), width: w, transform: pinned ? undefined : 'translateY(-100%)' }}
    >
      <strong className="truncate font-semibold">{title}</strong>
      {rows.map((row) => (
        <span key={row.name} className="flex items-center gap-1.5 text-muted-foreground">
          {row.dash
            ? <i className="w-2.5 shrink-0 border-t-2 border-dashed" style={{ borderColor: row.color }} />
            : <i className="size-2 shrink-0 rounded-full" style={{ background: row.color }} />}
          <span className="truncate">{row.name}</span>
          <b className="ms-auto ps-3 font-semibold text-foreground tabular-nums">{row.value}</b>
        </span>
      ))}
      {foot && <span className="border-t border-border pt-1 text-muted-foreground">{foot}</span>}
    </div>
  );
}

export interface Series {
  key: string;
  name: string;
  color: string;
  values: (number | null)[];
  area?: boolean;
  dash?: boolean;
}

/** The filled area between `low` and `high`, over each run of points that has both. */
function bandPaths(low: (number | null)[], high: (number | null)[], n: number, X: (i: number) => number, Y: (v: number) => number): string[] {
  return runs(Array.from({ length: n }, (_, i) => (low[i] == null || high[i] == null ? null : 0))).map((run) => {
    const edge = (values: (number | null)[]): [number, number][] => {
      const points = run.map((i): [number, number] => [X(i), Y(values[i]!)]);
      // One point alone is given a little width, so it can be seen.
      return points.length > 1 ? points : [[points[0][0] - 4, points[0][1]], [points[0][0] + 4, points[0][1]]];
    };
    return `${smoothPath(edge(high))}L${smoothPath(edge(low).reverse()).slice(1)}Z`;
  });
}

interface PointLabel { x: number; y: number; text: string; value: number; anchor: 'start' | 'middle' | 'end' }

/** Whether two labels run into each other, at about 7px a character of the smallest text size. */
function touches(a: PointLabel, b: PointLabel): boolean {
  const left = (l: PointLabel) => l.x - l.text.length * 7 * ({ start: 0, middle: 0.5, end: 1 }[l.anchor]);
  return Math.abs(a.y - b.y) < 14 && left(a) < left(b) + b.text.length * 7 + 4 && left(b) < left(a) + a.text.length * 7 + 4;
}

/** Moves each label up or down to the nearest place between `top` and `bottom` that is clear of `taken` and of the others. One with no place is left out. */
export function placeLabels(wanted: PointLabel[], taken: PointLabel[], top: number, bottom: number): PointLabel[] {
  const placed: PointLabel[] = [];
  for (const label of wanted) {
    const free = (y: number) => y >= top && y <= bottom && ![...taken, ...placed].some((other) => touches({ ...label, y }, other));
    for (let by = 0; by <= bottom - top; by++) {
      const y = [label.y - by, label.y + by].find(free);
      if (y === undefined) continue;
      placed.push({ ...label, y });
      break;
    }
  }
  return placed;
}

/** The labels that fit without touching each other. The highest and the last always stay. */
function fitLabels(all: PointLabel[], last: PointLabel | undefined): PointLabel[] {
  const highest = all.reduce<PointLabel | undefined>((best, l) => (!best || l.value > best.value ? l : best), undefined);
  const kept = [...new Set([highest, last])].filter((l) => l !== undefined);
  for (const l of all) if (!kept.includes(l) && !kept.some((k) => touches(k, l))) kept.push(l);
  return kept;
}

/**
 * Line, grouped or stacked bars over an x axis, with a keyboard-readable tooltip.
 * Time runs left to right in every language, so the drawing is always left to right.
 */
export function XYChart({
  label,
  labels,
  long,
  series: given,
  type = 'line',
  format,
  axisFormat,
  height = 220,
  integer = true,
  durations = false,
  stacked = false,
  share = false,
  previous,
  reference,
  levels = [],
  band,
  ahead = 0,
  marks,
  valued: write,
  onPick,
}: {
  label: string;
  labels: string[];
  /** Full names of each point for the tooltip (defaults to labels). */
  long?: string[];
  series: Series[];
  type?: 'line' | 'bars';
  format: (value: number | null) => string;
  axisFormat?: (value: number) => string;
  height?: number;
  integer?: boolean;
  /** Values are seconds: the axis uses minutes, hours and days, and one extreme value does not flatten the rest. */
  durations?: boolean;
  /** Bars on top of each other: the series are parts of one total. */
  stacked?: boolean;
  /** With `stacked`: every bar is 100% of its point. `format` still writes the real values, in the tooltip. */
  share?: boolean;
  /** The same points one period earlier, by series key, drawn as a dashed line. */
  previous?: Record<string, (number | null)[]>;
  /** One earlier figure for the whole period, as a dashed level. */
  reference?: { value: number; label: string } | null;
  /** Lines over the measured points (an average, a trend), each named at its end. */
  levels?: { key: string; label: string; values: number[] }[];
  /** The usual range of each point, as a soft area behind the first series. */
  band?: { low: (number | null)[]; high: (number | null)[]; label: string };
  /** The last `ahead` points are an estimate: dashed, not filled, and they cannot be opened. */
  ahead?: number;
  /** Indexes of unusual points, ringed. */
  marks?: number[];
  /** True writes every value that fits, false none; left out, the chart chooses. */
  valued?: boolean;
  /** Opens a point: click, tap, or Enter. */
  onPick?: (index: number) => void;
}) {
  const t = useTranslations('Analytics.insights.chart');
  const tk = useTranslations('Analytics.kit.chart');
  const percent = usePercent();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [touch, setTouch] = useState(false);
  const fill = useId().replace(/\W/g, '');
  const n = labels.length;
  const bars = type === 'bars';
  const names = long ?? labels;
  // Points before this one are measured, the rest are estimates.
  const real = n - Math.max(0, Math.min(ahead, n));
  if (!n) return <p className="py-6 text-center text-sm text-muted-foreground">{t('nothing')}</p>;

  const parts = stacked && share ? sharesOf(given.map((s) => s.values)) : null;
  const series = parts ? given.map((s, j) => ({ ...s, values: parts[j] })) : given;
  const before = series.flatMap((s) => (previous?.[s.key] ? [{ ...s, values: previous[s.key].slice(0, n) }] : []));
  const single = series.length === 1;
  // Few bars: each carries its number. A single line: its highest point does.
  const valued = write === undefined && bars && !stacked && n * series.length <= 12;
  const totals = labels.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const all = [...(stacked ? totals : series.flatMap((s) => s.values)), ...before.flatMap((s) => s.values), ...(reference ? [reference.value] : []), ...(band ? band.high.slice(0, n) : [])];
  const known = all.map((v) => v ?? 0);
  const levelTop = Math.max(0, ...levels.flatMap((l) => l.values));
  // Only a measured value opens the axis below zero: a trend that would go there stops at the axis.
  const low = stacked ? 0 : Math.min(0, ...known);
  const ticks = axisTicks(low, Math.max(levelTop, ...known), (v) =>
    parts ? 100 : !durations ? niceMax(v, integer) : low < 0 ? niceDurationMax(v) : Math.max(durationAxisMax(all), niceDurationMax(levelTop)));
  const floor = ticks[0], max = ticks[ticks.length - 1], zeroTick = ticks.indexOf(0);
  // Hanging bars write their values under them.
  const pl = 56, pr = 10, pt = 22, pb = bars && floor < 0 ? 38 : 24;
  const iw = Math.max(40, width - pl - pr), ih = height - pt - pb, gw = iw / n, base = pt + ih;
  const X = (i: number) => (bars || n === 1 ? pl + (i + 0.5) * gw : pl + (i * iw) / (n - 1));
  const Y = (v: number | null) => base - ((Math.min(v ?? 0, max) - floor) / (max - floor)) * ih;
  const zero = Y(0);
  // Steps on both sides of zero can be one more than a low chart has room to name.
  const named = (tick: number) => floor >= 0 || ih / (ticks.length - 1) >= 14 || (tick - zeroTick) % 2 === 0;
  const every = bars && n <= 6 ? 1 : Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 70))));
  const axis = parts ? (v: number) => percent(v, 100) : axisFormat ?? ((v: number) => format(v));
  const point = (i: number) => Math.max(0, Math.min(n - 1, i));
  const line = (values: (number | null)[]) => runs(values).map((run) => smoothPath(run.map((i) => [X(i), Y(values[i])])));
  const alone = (values: (number | null)[]) => runs(values).filter((run) => run.length === 1).map(([i]) => i);
  const part = (values: (number | null)[], from: number, to: number) => values.map((v, i) => (i >= from && i < to ? v : null));
  const markAt = (i: number) => (stacked ? totals[i] : series[0]?.values[i] ?? null);
  const barWidth = stacked ? Math.min(36, gw * 0.68) : Math.min(44, (gw * 0.72) / series.length);
  const under = (j: number, i: number) => series.slice(0, j).reduce((sum, s) => sum + (s.values[i] ?? 0), 0);
  const written = () => {
    // Every whole is 100%, so each part says its own percent, where it has the room.
    if (parts) return series.flatMap((s, j) => s.values.flatMap((v, i): PointLabel[] => {
      const from = under(j, i), text = percent(v ?? 0, 100), y = Y(from + (v ?? 0)), h = Y(from) - y;
      return h < 18 || text.length * 7 + 4 > barWidth ? [] : [{ x: X(i), y: y + h / 2 + 4, text, value: v ?? 0, anchor: 'middle' }];
    }));
    let last: PointLabel | undefined;
    const rows = stacked ? [totals.map((v) => v || null)] : series.map((s) => s.values);
    const all = rows.flatMap((values, j) => values.flatMap((v, i): PointLabel[] => {
      if (v == null || v > max || (bars && !v)) return [];
      const x = bars && !stacked ? X(i) + (j - (rows.length - 1) / 2) * barWidth : X(i);
      const anchor = bars || n === 1 ? 'middle' : i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle';
      const label: PointLabel = { x, y: bars && v < 0 ? Y(v) + 14 : Y(v) - (bars ? 6 : 9), text: format(v), value: v, anchor };
      if (j === 0) last = label;
      return [label];
    }));
    return fitLabels(all, last);
  };
  const above = (values: (number | null)[]) => values.flatMap((v, i) => (v != null && v > max ? [i] : []));

  const fromPointer = (e: PointerEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left - pl;
    setTouch(e.pointerType === 'touch');
    setActive(point(bars || n === 1 ? Math.floor(px / gw) : Math.round((px / iw) * (n - 1))));
  };
  const onKey = (event: KeyboardEvent<SVGSVGElement>) => {
    const current = active ?? n - 1;
    const next = ({ ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: n - 1 } as Record<string, number>)[event.key];
    if (next !== undefined) {
      event.preventDefault();
      setActive(point(next));
    } else if (event.key === 'Escape') setActive(null);
    else if ((event.key === 'Enter' || event.key === ' ') && onPick) {
      event.preventDefault();
      if (current < real) onPick(current);
    }
  };

  const tipRows = (i: number): TipRow[] => {
    const rows = series.flatMap((s, j): TipRow[] => {
      const was = before.find((b) => b.key === s.key);
      return [
        { color: s.color, name: s.name, value: `${parts && s.values[i] != null ? `${percent(s.values[i], 100)} · ` : ''}${format(given[j].values[i])}` },
        ...(was ? [{ color: 'var(--muted-foreground)', name: single ? tk('before') : `${s.name}, ${tk('before').toLowerCase()}`, value: format(was.values[i] ?? null), dash: true }] : []),
      ];
    });
    const low = band?.low[i], high = band?.high[i];
    if (band && low != null && high != null) rows.push({ color: `color-mix(in srgb, ${series[0]?.color} 35%, transparent)`, name: band.label, value: tk('range', { from: format(low), to: format(high) }) });
    return rows;
  };
  const title = (i: number) => (i < real ? names[i] : `${names[i]} (${tk('estimate')})`);
  const unusual = active != null && marks?.includes(active) ? tk('unusual') : '';
  const hint = onPick && !touch && active != null && active < real ? tk('pick') : '';
  const tipTop = active == null ? 0 : Math.min(...series.map((s) => Y(stacked ? totals[active] : s.values[active])));
  const announce = active == null ? '' : `${title(active)}: ${[...tipRows(active).map((row) => `${row.name} ${row.value}`), ...(unusual ? [unusual] : [])].join(', ')}`;
  const peak = write === undefined && !bars && single && n > 2 ? series[0].values.slice(0, real).reduce<number>((best, v, i, list) => ((v ?? -1) > (list[best] ?? -1) ? i : best), 0) : -1;
  const peakValue = peak < 0 ? null : series[0].values[peak];
  const texts = write ? written() : [];
  const rules = levels.flatMap(({ key, label: text, values }) => {
    const points = values.slice(0, real).map((v, i): [number, number] => [X(i), Y(Math.max(floor, v))]);
    if (!points.length) return [];
    const [start, end] = [points[0], points[points.length - 1]];
    // A level crosses the outer bars; a trend runs from the middle of the first to the middle of the last.
    const out = bars && values.every((v) => v === values[0]) ? gw / 2 : 0;
    const d = [[start[0] - out, start[1]], ...points, [end[0] + out, end[1]]].map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
    return [{ key, d, name: { x: end[0] + out, y: end[1] - 6, text, value: 0, anchor: 'end' as const } }];
  });
  const ruleNames = !rules.length ? [] : placeLabels(rules.map((l) => l.name), [
    ...(valued ? written() : texts),
    ...(peakValue != null && peakValue > 0 ? [{ x: X(peak), y: Y(peakValue) - 9, text: format(peakValue), value: 0, anchor: peak === 0 ? 'start' as const : peak === n - 1 ? 'end' as const : 'middle' as const }] : []),
    // Counted as standing at the lines' end, whatever its width.
    ...(reference ? [{ x: rules[0].name.x, y: Y(reference.value) - 6, text: reference.label, value: 0, anchor: 'end' as const }] : []),
  ], 12, base - 2);
  // New figures are new marks, so they draw in again.
  const drawing = `${type}${width > 0}${series.map((s) => `${s.key}:${s.values.join()}`).join('|')}`;

  return (
    <div ref={ref} className="relative min-w-0" style={{ minHeight: height }}>
      {width > 0 && (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          width={width}
          height={height}
          tabIndex={0}
          role="group"
          aria-roledescription={t('roleDescription')}
          aria-label={`${t('lineLabel', { label, count: n })}${onPick ? ` ${tk('pick')}` : ''}`}
          aria-describedby={levels.length ? `${fill}-levels` : undefined}
          className={cn('block touch-pan-y overflow-visible rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50', onPick ? 'cursor-pointer' : 'cursor-crosshair')}
          style={{ direction: 'ltr' }}
          onPointerMove={fromPointer}
          onPointerDown={fromPointer}
          onPointerLeave={(e) => { if (e.pointerType !== 'touch') setActive(null); }}
          onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) setActive((a) => a ?? n - 1); }}
          onBlur={() => setActive(null)}
          onKeyDown={onKey}
          onClick={onPick ? () => { if (active != null && active < real) onPick(active); } : undefined}
        >
          <defs>
            {series.map((s) => (
              <linearGradient key={s.key} id={`${fill}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" style={{ stopColor: s.color }} stopOpacity={0.24} />
                <stop offset="1" style={{ stopColor: s.color }} stopOpacity={0.02} />
              </linearGradient>
            ))}
          </defs>
          {ticks.map((value, tick) => {
            const y = Y(value);
            return (
              <g key={tick}>
                <line x1={pl} x2={width - pr} y1={y} y2={y} className="stroke-border" strokeWidth={1} strokeDasharray={value ? '2 4' : undefined} />
                {named(tick) && <text x={pl - 8} y={y + 4} textAnchor="end" className="fill-muted-foreground text-xs tabular-nums">{axis(value)}</text>}
              </g>
            );
          })}
          {labels.map((l, i) =>
            i % every === 0 && (n - 1 - i >= every / 2 || i === n - 1 || every === 1) ? (
              <text key={i} x={X(i)} y={height - 5} textAnchor="middle" className="fill-muted-foreground text-xs">{l}</text>
            ) : null,
          )}
          {active != null && bars && <rect x={pl + active * gw} y={pt} width={gw} height={ih} rx={6} className="fill-muted" />}
          {active != null && !bars && <line x1={X(active)} x2={X(active)} y1={pt} y2={base} className="stroke-muted-foreground/60" />}
          {band && series.length > 0 && bandPaths(band.low, band.high, n, X, Y).map((d) => (
            <path key={d} data-band d={d} fillOpacity={0.12} style={{ fill: series[0].color }} />
          ))}
          {before.map((s) => line(s.values).map((d, k) => (
            <path key={`${s.key}-${k}`} data-before={s.key} d={d} fill="none" className="stroke-muted-foreground" strokeOpacity={0.7} strokeWidth={1.5} strokeLinecap="round" strokeDasharray="3 5" />
          )))}
          <g key={drawing} className={bars ? undefined : 'viz-draw'}>
            {series.map((s, j) => {
              if (bars) {
                return s.values.map((v, i) => {
                  if (!v) return null;
                  const from = stacked ? under(j, i) : 0;
                  const hangs = !stacked && v < 0;
                  const last = !stacked || series.slice(j + 1).every((x) => !x.values[i]);
                  const x = stacked ? X(i) - barWidth / 2 : X(i) - (series.length * barWidth) / 2 + j * barWidth + 1;
                  const w = Math.max(1, stacked ? barWidth : barWidth - 2);
                  const top = hangs ? zero : Y(from + v);
                  const h = Math.max(1.5, hangs ? Y(v) - zero : Y(from) - top - (from ? 2 : 0));
                  return (
                    <g key={`${s.key}-${i}`} className="viz-grow-y" style={{ '--i': Math.min(i, 16), transformOrigin: hangs ? 'top' : undefined } as CSSProperties}>
                      <path d={column(x, top, w, h, last, hangs)} style={{ fill: s.color }} fillOpacity={i < real ? undefined : 0.4} />
                      {valued && <text x={x + w / 2} y={hangs ? top + h + 14 : top - 6} textAnchor="middle" className="fill-foreground text-xs font-medium tabular-nums">{format(v)}</text>}
                    </g>
                  );
                });
              }
              const solid = part(s.values, 0, real);
              return (
                <g key={s.key}>
                  {s.area && runs(solid).filter((run) => run.length > 1).map((run) => (
                    <path key={run[0]} d={`${smoothPath(run.map((i) => [X(i), Y(s.values[i])]))}L${X(run[run.length - 1])} ${zero}L${X(run[0])} ${zero}Z`} style={{ fill: `url(#${fill}-${s.key})` }} />
                  ))}
                  {line(solid).map((d, k) => (
                    <path key={k} d={d} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" style={{ stroke: s.color }} strokeDasharray={s.dash ? '5 5' : undefined} />
                  ))}
                  {real < n && line(part(s.values, real - 1, n)).map((d, k) => (
                    <path key={`ahead${k}`} data-estimate d={d} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" style={{ stroke: s.color }} strokeDasharray="5 5" />
                  ))}
                  {alone(s.values).map((i) => <circle key={i} cx={X(i)} cy={Y(s.values[i])} r={3} style={{ fill: s.color }} />)}
                  {above(s.values).map((i) => (
                    <path key={`up${i}`} d={`M${X(i) - 5} ${pt - 3}L${X(i)} ${pt - 10}L${X(i) + 5} ${pt - 3}Z`} style={{ fill: s.color }} />
                  ))}
                </g>
              );
            })}
          </g>
          {series.length > 0 && marks?.map((i) => (i < 0 || i >= n || markAt(i) == null ? null : (
            <circle key={i} data-mark cx={X(i)} cy={Y(markAt(i))} r={6} fill="none" strokeWidth={2} style={{ stroke: series[0].color }} />
          )))}
          {rules.map((l) => <path key={l.key} data-level={l.key} d={l.d} fill="none" className="stroke-muted-foreground" strokeWidth={1} strokeDasharray="5 3" />)}
          {texts.map((l) => (
            <text key={`${l.x}-${l.y}`} data-value x={l.x} y={l.y} textAnchor={l.anchor} className="fill-foreground stroke-grouped-surface text-xs font-medium tabular-nums" strokeWidth={3} paintOrder="stroke">{l.text}</text>
          ))}
          {ruleNames.map((l) => (
            <text key={l.text} aria-hidden data-level-name x={l.x} y={l.y} textAnchor="end" className="fill-muted-foreground stroke-grouped-surface text-xs tabular-nums" strokeWidth={4} paintOrder="stroke">{l.text}</text>
          ))}
          {reference && reference.value <= max && (
            <g>
              <line x1={pl} x2={width - pr} y1={Y(reference.value)} y2={Y(reference.value)} className="stroke-muted-foreground" strokeWidth={1.5} strokeDasharray="3 5" />
              <text x={width - pr} y={Y(reference.value) - 6} textAnchor="end" className="fill-muted-foreground stroke-grouped-surface text-xs tabular-nums" strokeWidth={4} paintOrder="stroke">{reference.label}</text>
            </g>
          )}
          {active == null && peakValue != null && peakValue > 0 && peakValue <= max && (
            <g className="viz-fade" style={{ '--i': 60 } as CSSProperties}>
              <circle cx={X(peak)} cy={Y(peakValue)} r={4} className="stroke-grouped-surface" strokeWidth={2} style={{ fill: series[0].color }} />
              <text x={X(peak)} y={Y(peakValue) - 9} textAnchor={peak === 0 ? 'start' : peak === n - 1 ? 'end' : 'middle'} className="fill-foreground text-xs font-semibold tabular-nums">{format(peakValue)}</text>
            </g>
          )}
          {active != null && !bars && series.map((s) => (s.values[active] == null ? null : (
            <circle key={s.key} cx={X(active)} cy={Y(s.values[active])} r={5} className="stroke-grouped-surface" strokeWidth={2} style={{ fill: s.color }} />
          )))}
        </svg>
      )}
      {active != null && width > 0 && (
        <Tooltip x={X(active)} y={tipTop} width={width} title={title(active)} rows={tipRows(active)} foot={[unusual, hint].filter(Boolean).join(' · ') || undefined} pinned={touch} />
      )}
      <p className="sr-only" aria-live="polite">{announce}</p>
      {levels.length > 0 && <p id={`${fill}-levels`} className="sr-only">{levels.map((l) => l.label).join(', ')}</p>}
    </div>
  );
}

/** Names the colours of a chart whose series cannot be switched off. */
export function ColorKey({ items }: { items: [name: string, color: string][] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
      {items.map(([name, color]) => (
        <li key={name} className="flex items-center gap-1.5"><i aria-hidden className="size-2.5 rounded-full" style={{ background: color }} />{name}</li>
      ))}
    </ul>
  );
}

/** Legend buttons that show or hide series; the last visible one cannot be hidden. */
export function Legend({ series, hidden, onToggle }: { series: { key: string; name: string; color: string }[]; hidden: Set<string>; onToggle: (key: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {series.map((s) => {
        const on = !hidden.has(s.key);
        const last = on && series.filter((x) => !hidden.has(x.key)).length === 1;
        return (
          <button
            key={s.key}
            type="button"
            aria-pressed={on}
            aria-disabled={last || undefined}
            onClick={() => !last && onToggle(s.key)}
            className={cn(
              'inline-flex h-7 pointer-coarse:min-h-11 items-center gap-1.5 rounded-full border border-border px-2.5 text-xs font-medium text-muted-foreground transition-[opacity,background-color] duration-150 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50',
              !on && 'opacity-45',
            )}
          >
            <i className="size-2 rounded-full" style={{ background: s.color }} />
            {s.name}
          </button>
        );
      })}
    </div>
  );
}

export interface DonutSegment {
  key: string;
  name: string;
  color: string;
  value: number;
}

/** A ring split into segments; arrow keys read each part, Enter picks it when `onPick` is given. */
export function Donut({
  label,
  segments,
  centre,
  sub,
  format,
  onPick,
}: {
  label: string;
  segments: DonutSegment[];
  centre: string;
  sub: string;
  format: (value: number) => string;
  onPick?: (key: string) => void;
}) {
  const t = useTranslations('Analytics.insights.chart');
  const [active, setActive] = useState<number | null>(null);
  const sum = segments.reduce((a, s) => a + s.value, 0);
  const R = 46, C = 2 * Math.PI * R;
  const lengths = segments.map((s) => (sum ? (s.value / sum) * C : 0));
  const starts = lengths.map((_, i) => lengths.slice(0, i).reduce((a, b) => a + b, 0));
  const share = (v: number) => (sum ? `${Math.round((v / sum) * 100)}%` : '0%');
  const onKey = (event: KeyboardEvent<SVGSVGElement>) => {
    const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
    if (step) {
      event.preventDefault();
      setActive((a) => (((a ?? (step > 0 ? -1 : 0)) + step) % segments.length + segments.length) % segments.length);
    } else if (event.key === 'Escape') setActive(null);
    else if (event.key === 'Enter' && onPick && active != null) onPick(segments[active].key);
  };
  const current = active == null ? null : segments[active];
  return (
    <div className="relative">
      <svg
        viewBox="0 0 120 120"
        tabIndex={0}
        role="group"
        aria-roledescription={t('roleDescription')}
        aria-label={t('donutLabel', { label, parts: segments.map((s) => `${s.name} ${format(s.value)}`).join(', ') })}
        className="block size-[148px] overflow-visible rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
      >
        <circle cx={60} cy={60} r={R} fill="none" className="stroke-muted" strokeWidth={13} />
        <g transform="rotate(-90 60 60)">
          {segments.map((s, i) => {
            const len = lengths[i];
            const dash = Math.max(0, len - (len > 4 && len < C - 1 ? 1.5 : 0));
            return (
              <circle
                key={s.key}
                cx={60}
                cy={60}
                r={R}
                fill="none"
                strokeWidth={active === i ? 17 : 13}
                strokeDasharray={`${dash} ${C}`}
                strokeDashoffset={-starts[i]}
                style={{ stroke: s.color, transition: 'stroke-width 150ms' }}
                className={onPick ? 'cursor-pointer' : undefined}
                onPointerMove={() => setActive(i)}
                onPointerLeave={() => setActive(null)}
                onClick={onPick ? () => onPick(s.key) : undefined}
              />
            );
          })}
        </g>
        <text x={60} y={62} textAnchor="middle" className="fill-foreground text-[19px] font-bold">{centre}</text>
        <text x={60} y={76} textAnchor="middle" className="fill-muted-foreground text-[10px]">{sub}</text>
      </svg>
      {current && (
        <Tooltip x={74} y={8} width={148} title={current.name} rows={[{ color: current.color, name: format(current.value), value: share(current.value) }]} />
      )}
      <p className="sr-only" aria-live="polite">{current ? `${current.name}: ${format(current.value)}, ${share(current.value)}` : ''}</p>
    </div>
  );
}

/** A donut with its key beside it (wraps under it on narrow cards). */
export function DonutWithKey({ donut, children }: { donut: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-4">
      {donut}
      <div className="grid min-w-[150px] flex-1 gap-0.5">{children}</div>
    </div>
  );
}

export function KeyRow({ color, name, value, share, pressed, onClick }: {
  color: string; name: string; value: string; share?: string; pressed?: boolean; onClick?: () => void;
}) {
  const body = (
    <>
      <i className="size-2.5 shrink-0 rounded-full" style={{ background: color }} />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      <b className="font-semibold tabular-nums">{value}</b>
      {share !== undefined && <small className="w-9 text-right text-xs text-muted-foreground tabular-nums">{share}</small>}
    </>
  );
  const cls = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]';
  if (!onClick) return <div className={cls}>{body}</div>;
  return (
    <button type="button" aria-pressed={pressed} onClick={onClick}
      className={cn(cls, 'transition-colors duration-150 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50', pressed && 'bg-primary-soft')}>
      {body}
    </button>
  );
}

export interface BarRow {
  key: string;
  name: string;
  value: number;
  text: string;
  color?: string;
  lead?: ReactNode;
  /** A button or a link per row. */
  onClick?: () => void;
  href?: string;
  /** Accessible name of the row's button or link. */
  action?: string;
  /** The row's part of the whole, after its value. */
  share?: string;
}

/** Horizontal bars with their values; rows can be buttons or links. `limit` folds a long list behind "Show all". `wideNames` gives long names half the row. `low`, the lowest value, makes room before a shared zero line when it is below zero. */
export function BarList({ rows, max, low = 0, label, limit, wideNames }: { rows: BarRow[]; max?: number; low?: number; label: string; limit?: number; wideNames?: boolean }) {
  const t = useTranslations('Analytics.kit.bars');
  const { isOpen } = useAreaAccess();
  const [all, setAll] = useState(false);
  const shown = limit && !all ? rows.slice(0, limit) : rows;
  const both = low < 0;
  const top = both ? Math.max(0, ...rows.map((r) => r.value)) : max || Math.max(1, ...rows.map((r) => r.value));
  // On a phone the bar goes under its name, so the name has room to be read.
  const cls = cn('grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 rounded-lg px-2 py-1.5 text-start text-[13px] pointer-coarse:min-h-11',
    wideNames ? 'sm:grid-cols-[minmax(96px,55%)_minmax(0,1fr)_auto]' : 'sm:grid-cols-[minmax(96px,30%)_minmax(0,1fr)_auto]');
  const interactive = 'transition-colors duration-150 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50';
  return (
    <>
    <ul className="grid gap-0.5" aria-label={label}>
      {shown.map((r, i) => {
        const span = both ? barSpan(r.value, low, top) : null;
        const inner = (
          <>
            <span className="flex min-w-0 items-center gap-2">{r.lead}<span className="truncate" title={typeof r.name === 'string' ? r.name : undefined}>{r.name}</span></span>
            <span className={cn('order-last col-span-2 h-2 overflow-hidden rounded-full bg-muted sm:order-none sm:col-span-1', both && 'relative')} aria-hidden>
              <i className={cn('viz-grow-x block h-full rounded-full transition-[width] duration-300', (both ? r.value !== 0 : r.value > 0) && 'min-w-[2px]')}
                style={{ marginInlineStart: span ? `${span.start.toFixed(1)}%` : undefined, width: `${(span?.width ?? Math.max(0, Math.min(100, (r.value / top) * 100))).toFixed(1)}%`, background: r.color ?? CHART_COLORS.primary, '--i': Math.min(i, 16) } as CSSProperties} />
              {both && <ZeroLine low={low} high={top} />}
            </span>
            <span className="flex items-baseline justify-end gap-2 whitespace-nowrap tabular-nums">
              <b className="min-w-[46px] text-end font-semibold">{r.text}</b>
              {r.share !== undefined && <small className="w-9 text-end text-xs text-muted-foreground">{r.share}</small>}
            </span>
          </>
        );
        return (
          <li key={r.key}>
            {r.href && isOpen(r.href) ? (
              <Link href={r.href} className={cn(cls, interactive)} aria-label={r.action}>{inner}</Link>
            ) : r.onClick ? (
              <button type="button" onClick={r.onClick} className={cn(cls, interactive)} aria-label={r.action}>{inner}</button>
            ) : (
              <div className={cls}>{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
    {limit !== undefined && rows.length > limit && (
      <button type="button" aria-expanded={all} onClick={() => setAll(!all)}
        className="mt-2 rounded-md px-2 py-1 text-[13px] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
        {all ? t('showFewer') : t('showAll', { count: rows.length })}
      </button>
    )}
    </>
  );
}

/** New conversations by hour of day as 24 shaded cells. */
export function Heatmap({ values, hourLabel, describe }: { values: number[]; hourLabel: (hour: number) => string; describe: (hour: number, value: number) => string }) {
  const t = useTranslations('Analytics.insights.chart');
  const id = useId();
  const [active, setActive] = useState<number | null>(null);
  const peak = Math.max(1, ...values);
  return (
    <div className="relative">
      <div className="viz-fade grid grid-cols-24 gap-0.5 sm:gap-[3px]" role="list" aria-label={t('heatmapLabel')} id={id}>
        {values.map((v, hour) => (
          <span
            key={hour}
            role="listitem"
            tabIndex={0}
            aria-label={describe(hour, v)}
            onPointerEnter={() => setActive(hour)}
            onPointerLeave={() => setActive(null)}
            onFocus={() => setActive(hour)}
            onBlur={() => setActive(null)}
            className="h-9 rounded-[3px] outline-none transition-transform duration-150 hover:scale-y-105 focus-visible:ring-2 focus-visible:ring-ring/50 sm:h-[46px] sm:rounded-[5px]"
            style={{ background: `color-mix(in srgb, var(--primary) ${Math.round((v / peak) * 92)}%, var(--muted))` }}
          />
        ))}
      </div>
      <div className="mt-1.5 flex justify-between text-xs text-muted-foreground" aria-hidden>
        {[0, 6, 12, 18, 23].map((h) => <span key={h}>{hourLabel(h)}</span>)}
      </div>
      {active != null && (
        <p className="pointer-events-none absolute -top-2 left-1/2 z-10 -translate-x-1/2 -translate-y-full rounded-lg border border-border bg-popover px-2.5 py-1.5 text-xs whitespace-nowrap text-popover-foreground shadow-lg" aria-hidden>
          {describe(active, values[active])}
        </p>
      )}
    </div>
  );
}
