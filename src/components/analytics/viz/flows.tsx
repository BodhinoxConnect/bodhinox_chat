'use client';

/**
 * Columns with lines, stacked bars, waterfall and ribbons: the chart types that show how figures add up or run together.
 * Each is one tab stop: the arrow keys move through the marks, Enter opens one, Escape clears.
 */

import { useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { ColorKey, niceDurationMax, niceMax, smoothPath, Tooltip, useWidth, type TipRow } from '@/components/analytics/insights/charts';
import { useAxisDuration, usePercent } from '@/components/analytics/insights/format';
import { fallColor, type VizUnit } from '@/lib/analytics/viz';
import { cn } from '@/lib/utils';
import type { VizProps } from './props';

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-ring/50';
const TEXT = 'fill-muted-foreground text-xs tabular-nums';
const MUTED = 'var(--muted-foreground)';

/* ---- Geometry ---- */

/** Room for the axis text at the left, a margin at the right, a value above the highest mark, and the names under the plot. */
const LEFT = 56, RIGHT = 10, HEAD = 18, FOOT = 22;
const innerWidth = (width: number) => Math.max(40, width - LEFT - RIGHT);

type Values = readonly (number | null)[];
export interface Range { min: number; max: number; step: number }

/** A round axis around the values. It always holds zero, and zero is always one of its steps. */
export function niceRange(values: Values, unit: VizUnit): Range {
  const known = values.filter((v): v is number => v != null);
  const low = Math.min(0, ...known), high = Math.max(0, ...known);
  const span = high - low || 4;
  const step = (unit === 'duration' ? niceDurationMax(span) : niceMax(span, unit === 'count')) / 4;
  // The small amount keeps 0.30000000000000004 from asking for one more step; adding 0 turns -0 into 0.
  const min = Math.floor(low / step + 1e-9) * step + 0;
  const max = Math.ceil(high / step - 1e-9) * step + 0;
  return { min, max: max === min ? 4 * step : max, step };
}

/** The steps that have room for their text in a plot this high, counted from zero. */
export function ticksOf({ min, max, step }: Range, height: number): number[] {
  const low = Math.round(min / step), high = Math.round(max / step);
  const every = Math.max(1, Math.ceil((14 * (high - low)) / Math.max(1, height)));
  const out: number[] = [];
  for (let k = low; k <= high; k++) if (k % every === 0) out.push(k * step);
  // Room for one text only: the far end says more than zero.
  return out.length > 1 ? out : [(high || low) * step];
}

const scale = ({ min, max }: Range, base: number, height: number) => (v: number) => base - ((v - min) / (max - min)) * height;

export interface ComboPlot { columns: number[]; top: number; height: number; named: boolean }

/** One plot per unit, in the order the units come; the first holds the columns and is twice as high as each other one. */
export function comboPlots(units: readonly VizUnit[], height: number): ComboPlot[] {
  const kinds = [...new Set(units)];
  const share = (gap: number) => Math.max(0, height - FOOT - HEAD - gap * (kinds.length - 1)) / (kinds.length === 1 ? 1 : kinds.length + 1);
  // A very low card has no room for names between the plots; the tooltip and the legend still give them.
  const named = share(18) >= 12;
  const gap = named ? 18 : 4;
  const part = share(gap);
  return kinds.map((unit, k) => ({
    columns: units.flatMap((u, i) => (u === unit ? [i] : [])),
    top: HEAD + (k && part * (k + 1) + gap * k),
    height: k || kinds.length === 1 ? part : part * 2,
    named: named && k > 0,
  }));
}

/** Where each bar starts and ends: every one starts where the one before ended. Nothing measured leaves the level as it was. */
export function waterfallSteps(values: Values): { from: number; to: number }[] {
  let at = 0;
  return values.map((v) => {
    const from = at;
    at += v ?? 0;
    return { from, to: at };
  });
}

export interface Box { x: number; y: number; w: number; h: number }

/** One bar per value and a last one, from zero, for the total. */
export function waterfallLayout(values: Values, total: number, width: number, height: number, unit: VizUnit) {
  const steps = [...waterfallSteps(values), { from: 0, to: total }];
  const range = niceRange(steps.map((s) => s.to), unit);
  const base = height - FOOT, plot = Math.max(0, base - HEAD);
  const Y = scale(range, base, plot);
  const gw = innerWidth(width) / steps.length, w = Math.min(44, gw * 0.72);
  const bars = steps.map(({ from, to }, i): Box => {
    const h = Math.abs(Y(from) - Y(to));
    // A small amount stays visible as a line, inside the plot.
    const seen = from === to ? 0 : Math.max(1.5, h);
    return { x: LEFT + (i + 0.5) * gw - w / 2, y: Math.max(HEAD, Math.min(Y(from), Y(to), base - seen)), w, h: seen };
  });
  return { steps, range, Y, plot, bars };
}

/** The parts of a row that are there, largest first; equal parts keep the order of their columns. */
export function ranked(values: Values): number[] {
  return values.flatMap((v, i) => (v != null && v > 0 ? [i] : [])).sort((a, b) => values[b]! - values[a]! || a - b);
}

export interface RibbonNode extends Box { row: number; col: number }

/** Every row as a column of its parts with the largest on top, and per part one path of all the bands that join its places. */
export function ribbonLayout(rows: readonly Values[], count: number, width: number, height: number, unit: VizUnit) {
  const totals = rows.map((values) => values.reduce<number>((sum, v) => sum + Math.max(0, v ?? 0), 0));
  const range = niceRange(totals, unit);
  const base = height - FOOT, plot = Math.max(0, base - HEAD);
  const Y = scale(range, base, plot);
  const gw = innerWidth(width) / Math.max(1, rows.length);
  const w = Math.min(36, gw * (rows.length > 24 ? 0.3 : 0.5));
  const places = rows.map((values, row) => {
    const x = LEFT + (row + 0.5) * gw - w / 2;
    const out = new Map<number, RibbonNode>();
    let level = totals[row];
    for (const col of ranked(values)) {
      const y = Y(level);
      level -= values[col]!;
      const h = Math.max(0, Y(level) - y);
      // The hairline between two parts, where there is room for one.
      const gap = h > 4 ? 1 : 0;
      out.set(col, { row, col, x, y: y + gap, w, h: h - gap });
    }
    return out;
  });
  const n = (v: number) => v.toFixed(1);
  const ribbons = Array.from({ length: count }, (_, col) => places.slice(1).map((next, i) => {
    const a = places[i].get(col), b = next.get(col);
    if (!a || !b) return '';
    const from = a.x + a.w, to = b.x, mid = (from + to) / 2;
    return `M${n(from)} ${n(a.y)}C${n(mid)} ${n(a.y)} ${n(mid)} ${n(b.y)} ${n(to)} ${n(b.y)}V${n(b.y + b.h)}C${n(mid)} ${n(b.y + b.h)} ${n(mid)} ${n(a.y + a.h)} ${n(from)} ${n(a.y + a.h)}Z`;
  }).join(''));
  return { totals, range, Y, plot, nodes: places.flatMap((p) => [...p.values()]), ribbons };
}

/** A name cut to about `px` pixels of 12px text. */
const clip = (text: string, px: number) => {
  const most = Math.max(2, Math.floor(px / 7));
  return text.length > most ? `${text.slice(0, most - 1)}…` : text;
};

/**
 * The names under the marks that have room, centred on their mark. Dates are thinned out whole, other names are cut first.
 * `end` keeps the last one whatever it takes (the total of a waterfall).
 */
export function axisNames(labels: readonly string[], width: number, time: boolean, end = false): { x: number; text: string }[] {
  const n = labels.length, gw = innerWidth(width) / Math.max(1, n);
  const need = time ? Math.max(0, ...labels.map((l) => l.length)) * 7 + 8 : n <= 6 ? 36 : 64;
  const every = Math.max(1, Math.ceil(need / gw));
  const all = labels.map((label, i) => {
    const text = time || (end && i === n - 1) ? label : clip(label, gw * every - 4);
    return { x: LEFT + (i + 0.5) * gw, text, half: text.length * 3.5 };
  });
  const last = all[n - 1];
  const edge = end && last ? Math.min(last.x, width - last.half) : width;
  const limit = end && last ? edge - last.half - 4 : width;
  const kept = all.filter((l, i) => i % every === 0 && (i === 0 || l.x + l.half <= limit) && !(end && i === n - 1));
  // One name only can still be too close to the end that has to stay.
  const shown = end && kept.length === 1 && n > 1 && kept[0].x + kept[0].half > limit ? [] : kept;
  return [...shown.map(({ x, text }) => ({ x, text })), ...(end && last ? [{ x: edge, text: last.text }] : [])];
}

export interface MarkText { x: number; y: number; text: string }

/** The texts (centred on x, y the baseline) that lie inside `area` and touch neither `taken` nor each other. The first ones win. */
export function fitTexts(all: readonly MarkText[], area: Box, taken: readonly Box[] = []): MarkText[] {
  const boxes = [...taken];
  return all.filter((l) => {
    const w = l.text.length * 7;
    const box = { x: l.x - w / 2, y: l.y - 10, w, h: 12 };
    if (box.x < area.x || box.y < area.y || box.x + w > area.x + area.w || box.y + box.h > area.y + area.h) return false;
    if (boxes.some((b) => box.x < b.x + b.w + 4 && b.x < box.x + w + 4 && box.y < b.y + b.h + 1 && b.y < box.y + box.h + 1)) return false;
    boxes.push(box);
    return true;
  });
}

/** A column from the zero line to its value, rounded only at the far end. It hangs when the value is below zero. */
function columnPath(x: number, w: number, zero: number, end: number): string {
  const up = end < zero ? 1 : -1;
  const r = Math.min(4, w / 2, Math.abs(zero - end));
  return `M${x} ${zero}V${end + up * r}Q${x} ${end} ${x + r} ${end}H${x + w - r}Q${x + w} ${end} ${x + w} ${end + up * r}V${zero}Z`;
}

/** Runs of known points; a gap in the figures stays a gap in the line. */
function runs(values: Values): number[][] {
  const out: number[][] = [];
  values.forEach((v, i) => {
    if (v == null) return;
    const last = out[out.length - 1];
    if (last && last[last.length - 1] === i - 1) last.push(i);
    else out.push([i]);
  });
  return out;
}

/* ---- Shared behaviour ---- */

function Nothing() {
  const t = useTranslations('Analytics.viz');
  return <p role="status" className="py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>;
}

/** Axis text of a unit: short durations, percents as the card writes them, compact money and numbers. */
function useAxis(format: VizProps['format']) {
  const duration = useAxisDuration();
  const number = useFormatter();
  return (unit: VizUnit) => (v: number) =>
    unit === 'duration' ? (v < 0 ? `-${duration(-v)}` : duration(v))
      : unit === 'percent' || unit === 'money' ? format(v, unit, true) : number.number(v, { notation: 'compact', maximumFractionDigits: 1 });
}

/** One tab stop over `count` marks: arrows move, Enter opens, Escape clears. */
function useMarks(count: number, moves: Record<string, number>, pick?: (index: number) => void) {
  const [at, setActive] = useState<number | null>(null);
  const active = at != null && at < count ? at : null;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') setActive(null);
    else if ((event.key === 'Enter' || event.key === ' ') && pick && active != null) {
      event.preventDefault();
      pick(active);
    } else {
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : event.key in moves ? (active == null ? 0 : active + moves[event.key]) : null;
      if (next == null) return;
      event.preventDefault();
      setActive(Math.max(0, Math.min(count - 1, next)));
    }
  };
  return { count, active, setActive, onKeyDown, pick };
}

const ACROSS = { ArrowRight: 1, ArrowLeft: -1 };
const spoken = (title: string, rows: TipRow[]) => `${title}: ${rows.map((r) => `${r.name} ${r.value}`).join(', ')}`;

interface Tip { y: number; title: string; rows: TipRow[]; foot?: string }

/** The drawing with its tab stop, pointer, tooltip and spoken text. The marks stand side by side in bands of equal width. */
function Frame({ boxRef, width, height, label, marks, tip, children }: {
  boxRef: RefObject<HTMLDivElement | null>;
  width: number;
  height: number;
  label: string;
  marks: ReturnType<typeof useMarks>;
  tip: Tip | null;
  children: ReactNode;
}) {
  const t = useTranslations('Analytics.viz.flows');
  const { count, active, setActive, pick } = marks;
  const gw = innerWidth(width) / count;
  const point = (e: PointerEvent<SVGSVGElement>) => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left - LEFT;
    setActive(Math.max(0, Math.min(count - 1, Math.floor(x / gw))));
  };
  return (
    <div ref={boxRef} role="group" tabIndex={0} aria-label={t('aria', { label, count })} onKeyDown={marks.onKeyDown} onBlur={() => setActive(null)}
      className={cn('relative min-w-0 rounded-md', FOCUS)} style={{ minHeight: height }}>
      {width > 0 && (
        <svg aria-hidden width={width} height={height} className={cn('block touch-pan-y', pick && 'cursor-pointer')} style={{ direction: 'ltr' }}
          onPointerMove={point} onPointerDown={point}
          onPointerLeave={(e) => { if (e.pointerType !== 'touch') setActive(null); }}
          onClick={pick && active != null ? () => pick(active) : undefined}>
          {children}
        </svg>
      )}
      {tip && active != null && width > 0 && <Tooltip x={LEFT + (active + 0.5) * gw} y={tip.y} width={width} title={tip.title} rows={tip.rows} foot={tip.foot} />}
      <p className="sr-only" aria-live="polite">{tip ? spoken(tip.title, tip.rows) : ''}</p>
    </div>
  );
}

/** Level lines with their texts, and the zero line. */
function Levels({ range, plot, Y, width, text }: { range: Range; plot: number; Y: (v: number) => number; width: number; text: (v: number) => string }) {
  return (
    <>
      {ticksOf(range, plot).map((v) => (
        <g key={v}>
          {v !== 0 && <line x1={LEFT} x2={width - RIGHT} y1={Y(v)} y2={Y(v)} className="stroke-border" strokeDasharray="2 4" />}
          <text x={LEFT - 8} y={Y(v) + 4} textAnchor="end" className={TEXT}>{text(v)}</text>
        </g>
      ))}
      <line x1={LEFT} x2={width - RIGHT} y1={Y(0)} y2={Y(0)} className="stroke-border" />
    </>
  );
}

const Names = ({ items, height }: { items: { x: number; text: string }[]; height: number }) =>
  items.map((l) => <text key={l.x} x={l.x} y={height - 6} textAnchor="middle" className={TEXT}>{l.text}</text>);

const Written = ({ items }: { items: MarkText[] }) =>
  items.map((l) => (
    <text key={`${l.x}-${l.y}`} data-value x={l.x} y={l.y} textAnchor="middle" strokeWidth={3} paintOrder="stroke"
      className="pointer-events-none fill-foreground stroke-grouped-surface text-xs font-medium tabular-nums">{l.text}</text>
  ));

/* ---- Columns with lines ---- */

export function VizCombo(props: VizProps) {
  return props.data.rows.some((r) => r.values.some((v) => !!v)) ? <Combo {...props} /> : <Nothing />;
}

function Combo({ label, data, format, height = 220, values, legend, target, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const axis = useAxis(format);
  const [ref, width] = useWidth<HTMLDivElement>();
  const { rows, columns } = data;
  const marks = useMarks(rows.length, ACROSS, onPick && ((i) => onPick(rows[i].key)));
  const { active } = marks;
  const iw = innerWidth(width), gw = iw / rows.length, bar = Math.min(44, gw * 0.72);
  const X = (i: number) => LEFT + (i + 0.5) * gw;

  // Every unit has a plot and an axis of its own: two scales in one plot would invent a relation between the figures.
  const plots = comboPlots(columns.map((c) => c.unit), height).map((p, k) => {
    const unit = columns[p.columns[0]].unit;
    const range = niceRange([...rows.flatMap((r) => p.columns.map((c) => r.values[c] ?? null)), k === 0 ? target ?? null : null], unit);
    return { ...p, unit, range, Y: scale(range, p.top + p.height, p.height), name: p.named ? clip(p.columns.map((c) => columns[c].name).join(', '), iw) : '' };
  });
  const first = plots[0], bottom = height - FOOT;
  // A column that is too small to see is still a line on the axis.
  const end = (v: number) => (Math.abs(first.Y(v) - first.Y(0)) < 1.5 ? first.Y(0) - Math.sign(v) * 1.5 : first.Y(v));

  const goal = target == null ? null : { y: first.Y(target), text: t('plots.target', { value: format(target, columns[0].unit) }) };
  // The text stands on its line, or hangs from it where the line is at the top.
  const goalText = goal && (goal.y < 17 ? goal.y + 14 : goal.y - 6);
  const written = values && width > 0 ? fitTexts(
    plots.flatMap((p) => p.columns.flatMap((c) => rows.flatMap((r, i) => {
      const v = r.values[c];
      return v == null || (c === 0 && !v) ? [] : [{ x: X(i), y: c === 0 ? (v < 0 ? end(v) + 14 : end(v) - 6) : p.Y(v) - 9, text: format(v, p.unit) }];
    }))),
    { x: 0, y: 0, w: width, h: bottom },
    [
      ...plots.filter((p) => p.name).map((p) => ({ x: LEFT, y: p.top - 15, w: p.name.length * 7, h: 12 })),
      ...(goal && goalText != null ? [{ x: width - RIGHT - goal.text.length * 7, y: goalText - 10, w: goal.text.length * 7, h: 12 }] : []),
    ],
  ) : [];

  const tip: Tip | null = active == null ? null : {
    y: first.Y(Math.max(0, rows[active].values[0] ?? 0)),
    title: rows[active].long ?? rows[active].label,
    rows: columns.map((c, j) => ({ color: c.color, name: c.name, value: format(rows[active].values[j] ?? null, c.unit) })),
    foot: onPick ? t('parts.pick') : undefined,
  };

  return (
    <div className="min-w-0 space-y-2">
      {legend !== false && columns.length > 1 && <ColorKey items={columns.map((c) => [c.name, c.color])} />}
      <Frame boxRef={ref} width={width} height={height} label={label} marks={marks} tip={tip}>
        {active != null && (
          <>
            <rect x={LEFT + active * gw} y={first.top} width={gw} height={Math.max(0, bottom - first.top)} rx={Math.min(6, gw / 2)} className="fill-muted" />
            <line x1={X(active)} x2={X(active)} y1={first.top} y2={bottom} className="stroke-muted-foreground/60" />
          </>
        )}
        {plots.map((p) => (
          <g key={p.unit}>
            {p.name && <text x={LEFT} y={p.top - 5} className={cn(TEXT, 'font-medium')}>{p.name}</text>}
            <Levels range={p.range} plot={p.height} Y={p.Y} width={width} text={axis(p.unit)} />
            {p.columns.map((c) => {
              const color = columns[c].color;
              if (c === 0) return rows.map((r, i) => {
                const v = r.values[0];
                return !v ? null : (
                  <path key={r.key} d={columnPath(X(i) - bar / 2, bar, p.Y(0), end(v))} className="viz-grow-y"
                    style={{ fill: color, transformOrigin: v < 0 ? 'top' : undefined, '--i': Math.min(i, 16) } as CSSProperties} />
                );
              });
              const line = rows.map((r) => r.values[c] ?? null);
              const dot = active == null ? null : line[active];
              return (
                <g key={columns[c].key} className="viz-fade" style={{ '--i': 30 } as CSSProperties}>
                  {runs(line).map((run) => run.length === 1
                    ? <circle key={run[0]} cx={X(run[0])} cy={p.Y(line[run[0]]!)} r={3} style={{ fill: color }} />
                    : <path key={run[0]} d={smoothPath(run.map((i) => [X(i), p.Y(line[i]!)]))} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" style={{ stroke: color }} />)}
                  {active != null && dot != null && <circle cx={X(active)} cy={p.Y(dot)} r={5} strokeWidth={2} className="stroke-grouped-surface" style={{ fill: color }} />}
                </g>
              );
            })}
          </g>
        ))}
        {goal && goalText != null && (
          <g>
            <line x1={LEFT} x2={width - RIGHT} y1={goal.y} y2={goal.y} className="stroke-muted-foreground" strokeWidth={1.5} strokeDasharray="3 5" />
            <text x={width - RIGHT} y={goalText} textAnchor="end" strokeWidth={4} paintOrder="stroke" className={cn(TEXT, 'stroke-grouped-surface')}>{goal.text}</text>
          </g>
        )}
        <Written items={written} />
        <Names items={axisNames(rows.map((r) => r.label), width, data.time)} height={height} />
      </Frame>
    </div>
  );
}

/* ---- Stacked bars ---- */

const sumOf = (values: Values) => (values.every((v) => v == null) ? null : values.reduce<number>((sum, v) => sum + Math.max(0, v ?? 0), 0));

export function VizStackedBars(props: VizProps) {
  return props.data.rows.some((r) => sumOf(r.values)) ? <StackedBars {...props} /> : <Nothing />;
}

function StackedBars({ label, data, format, values, legend, share, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const tb = useTranslations('Analytics.kit.bars');
  const percent = usePercent();
  const [all, setAll] = useState(false);
  const [ref, width] = useWidth<HTMLDivElement>();
  const shown = all ? data.rows : data.rows.slice(0, 8);
  const { active, setActive, onKeyDown } = useMarks(shown.length, { ArrowDown: 1, ArrowUp: -1 }, onPick && ((i) => onPick(shown[i].key)));
  const unit = data.columns[0].unit;
  // Over every row, so the bars keep their length when the rest is shown.
  const max = Math.max(...data.rows.map((r) => sumOf(r.values) ?? 0));
  const title = (i: number) => shown[i].long ?? shown[i].label;
  const tipRows = (i: number): TipRow[] => {
    const total = sumOf(shown[i].values) ?? 0;
    return data.columns.map((c, j) => {
      const v = shown[i].values[j] ?? null;
      return { color: c.color, name: c.name, value: share && v != null && total ? `${format(v, unit)} · ${percent(v, total)}` : format(v, unit) };
    });
  };
  return (
    <div className="space-y-3">
      {legend !== false && <ColorKey items={data.columns.map((c) => [c.name, c.color])} />}
      <div ref={ref} className="relative">
        <div role="group" tabIndex={0} aria-label={t('plots.aria', { label, count: shown.length })} onKeyDown={onKeyDown}
          onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)} className={cn('grid gap-1 rounded-lg', FOCUS)}>
          {shown.map((r, i) => {
            const total = sumOf(r.values);
            const length = !total ? 0 : share ? 1 : total / max;
            const px = Math.max(0, width - 16) * length;
            const parts = data.columns.flatMap((c, j) => ((r.values[j] ?? 0) > 0 ? [{ ...c, value: r.values[j]! }] : []));
            return (
              <div key={r.key} onPointerEnter={() => setActive(i)} onClick={onPick ? () => onPick(r.key) : undefined}
                className={cn('relative grid min-h-6 gap-1 rounded-lg px-2 py-1.5 transition-colors duration-150', active === i && 'bg-muted', onPick && 'cursor-pointer')}>
                {active === i && <Tooltip x={width / 2} y={12} width={width} title={title(i)} rows={tipRows(i)} />}
                <span className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 truncate text-[13px]">{r.label}</span>
                  <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">{format(total, unit)}</span>
                </span>
                <span aria-hidden className={values ? 'h-5' : 'h-3'}>
                  {/* The gaps of many parts would be longer than a short bar. */}
                  <span className={cn('viz-grow-x flex h-full overflow-hidden rounded', !!total && 'min-w-[2px]', (!width || px >= parts.length * 6) && 'gap-[2px]')}
                    style={{ width: `${length * 100}%`, '--i': Math.min(i, 16) } as CSSProperties}>
                    {total ? parts.map((p) => {
                      const text = share ? percent(p.value, total) : format(p.value, unit);
                      return (
                        <span key={p.key} data-part className="flex min-w-0 basis-0 items-center justify-center overflow-hidden" style={{ flexGrow: p.value / total, background: p.color }}>
                          {values && (px * p.value) / total >= text.length * 7 + 14 && (
                            <span className="rounded bg-grouped-surface/90 px-1 text-xs whitespace-nowrap text-foreground tabular-nums">{text}</span>
                          )}
                        </span>
                      );
                    }) : null}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
        <p className="sr-only" aria-live="polite">{active == null ? '' : spoken(title(active), tipRows(active))}</p>
      </div>
      {data.rows.length > 8 && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)}
          className={cn('rounded-md px-2 py-1 text-[13px] font-medium text-primary hover:underline pointer-coarse:min-h-11', FOCUS)}>
          {all ? tb('showFewer') : tb('showAll', { count: data.rows.length })}
        </button>
      )}
    </div>
  );
}

/* ---- Waterfall ---- */

export function VizWaterfall(props: VizProps) {
  return props.data.rows.some((r) => !!r.values[0]) ? <Waterfall {...props} /> : <Nothing />;
}

function Waterfall({ label, data, format, height = 220, values, legend, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const axis = useAxis(format);
  const [ref, width] = useWidth<HTMLDivElement>();
  const { rows } = data;
  const n = rows.length, column = data.columns[0], unit = column.unit;
  const amounts = rows.map((r) => r.values[0] ?? null);
  const total = data.totals[0] ?? amounts.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  const { steps, range, Y, plot, bars } = waterfallLayout(amounts, total, width, height, unit);
  // The last mark is the total, which has no row to open.
  const marks = useMarks(n + 1, ACROSS, onPick && ((i) => { if (i < n) onPick(rows[i].key); }));
  const { active } = marks;
  const gw = innerWidth(width) / (n + 1);
  const amount = (i: number) => (i < n ? amounts[i] : total);
  const fall = fallColor(column.color);
  const color = (i: number) => (i === n ? MUTED : (amounts[i] ?? 0) < 0 ? fall : rows[i].color ?? column.color);

  // A rise carries its value above it, a fall below it.
  const written = values && width > 0 ? fitTexts(bars.map((_, i) => i).reverse().flatMap((i) => {
    const v = amount(i), b = bars[i];
    return !v ? [] : [{ x: b.x + b.w / 2, y: v < 0 ? b.y + b.h + 14 : b.y - 6, text: format(v, unit) }];
  }), { x: 0, y: 0, w: width, h: height - FOOT }) : [];

  const tip: Tip | null = active == null ? null : {
    y: bars[active].y,
    title: active === n ? t('plots.total') : rows[active].long ?? rows[active].label,
    rows: [
      { color: color(active), name: column.name, value: format(amount(active), unit) },
      ...(active < n ? [{ color: MUTED, name: t('flows.soFar'), value: format(steps[active].to, unit) }] : []),
    ],
    foot: onPick && active < n ? t('parts.pick') : undefined,
  };

  return (
    <div className="min-w-0 space-y-2">
      {legend !== false && amounts.some((v) => (v ?? 0) < 0) && (
        <ColorKey items={[[t('flows.increase'), column.color], [t('flows.decrease'), fall], [t('plots.total'), MUTED]]} />
      )}
      <Frame boxRef={ref} width={width} height={height} label={label} marks={marks} tip={tip}>
        {active != null && <rect x={LEFT + active * gw} y={HEAD} width={gw} height={plot} rx={Math.min(6, gw / 2)} className="fill-muted" />}
        <Levels range={range} plot={plot} Y={Y} width={width} text={axis(unit)} />
        {bars.slice(0, -1).map((b, i) => (
          // Over a row with nothing measured the line runs through.
          <line key={rows[i].key} data-link x1={amounts[i] ? b.x + b.w : b.x} x2={bars[i + 1].x} y1={Y(steps[i].to)} y2={Y(steps[i].to)} className="stroke-muted-foreground/60" />
        ))}
        {bars.map((b, i) => (b.h ? (
          <rect key={i < n ? rows[i].key : 'viz-total'} data-bar x={b.x} y={b.y} width={b.w} height={b.h} rx={Math.min(3, b.w / 2, b.h / 2)}
            className="viz-fade" style={{ fill: color(i), '--i': Math.min(i * 2, 40) } as CSSProperties} />
        ) : null))}
        <Written items={written} />
        <Names items={axisNames([...rows.map((r) => r.label), t('plots.total')], width, data.time, true)} height={height} />
      </Frame>
    </div>
  );
}

/* ---- Ribbons ---- */

export function VizRibbon(props: VizProps) {
  return props.data.rows.some((r) => sumOf(r.values)) ? <Ribbon {...props} /> : <Nothing />;
}

function Ribbon({ label, data, format, height = 220, values, legend, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const axis = useAxis(format);
  const [ref, width] = useWidth<HTMLDivElement>();
  const { rows, columns } = data;
  const unit = columns[0].unit;
  const marks = useMarks(rows.length, ACROSS, onPick && ((i) => onPick(rows[i].key)));
  const { active } = marks;
  const { totals, range, Y, plot, nodes, ribbons } = ribbonLayout(rows.map((r) => r.values), columns.length, width, height, unit);
  const gw = innerWidth(width) / rows.length;

  const written = values && width > 0 ? fitTexts(
    totals.flatMap((v, i) => (v ? [{ x: LEFT + (i + 0.5) * gw, y: Y(v) - 6, text: format(v, unit) }] : [])),
    { x: 0, y: 0, w: width, h: height - FOOT },
  ) : [];

  const order = active == null ? [] : ranked(rows[active].values);
  const tip: Tip | null = active == null ? null : {
    y: Y(totals[active]),
    title: rows[active].long ?? rows[active].label,
    // In the order of the drawing, then the parts that are not in it.
    rows: [...order, ...columns.map((_, c) => c).filter((c) => !order.includes(c))].map((c) => ({ color: columns[c].color, name: columns[c].name, value: format(rows[active].values[c] ?? null, unit) })),
    foot: onPick ? t('parts.pick') : undefined,
  };

  return (
    <div className="min-w-0 space-y-2">
      {legend !== false && <ColorKey items={columns.map((c) => [c.name, c.color])} />}
      <Frame boxRef={ref} width={width} height={height} label={label} marks={marks} tip={tip}>
        {active != null && <rect x={LEFT + active * gw} y={HEAD} width={gw} height={plot} rx={Math.min(6, gw / 2)} className="fill-muted" />}
        <Levels range={range} plot={plot} Y={Y} width={width} text={axis(unit)} />
        <g className="viz-fade" style={{ '--i': 20 } as CSSProperties}>
          {ribbons.map((d, c) => d && <path key={columns[c].key} data-ribbon d={d} fillOpacity={0.3} style={{ fill: columns[c].color }} />)}
        </g>
        {nodes.map((b) => (
          <rect key={`${b.row}-${b.col}`} data-node x={b.x} y={b.y} width={b.w} height={b.h} rx={Math.min(2, b.w / 4, b.h / 2)}
            className="viz-fade" style={{ fill: columns[b.col].color, '--i': Math.min(b.row, 40) } as CSSProperties} />
        ))}
        <Written items={written} />
        <Names items={axisNames(rows.map((r) => r.label), width, data.time)} height={height} />
      </Frame>
    </div>
  );
}
