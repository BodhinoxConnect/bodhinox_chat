'use client';

/**
 * The number, time, bar, scatter, calendar and table types of a custom dashboard chart. All take the same props,
 * so one can replace another in place.
 */

import { useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { ChevronDown, ChevronUp } from 'lucide-react';

import { axisTicks, BarList, barSpan, ColorKey, niceDurationMax, niceMax, Tooltip, useWidth, XYChart, ZeroLine, type TipRow } from '@/components/analytics/insights/charts';
import { useAxisDuration, useDayLabel, useDelta, usePercent } from '@/components/analytics/insights/format';
import { DeltaText } from '@/components/analytics/kit/metric-strip';
import { Sparkline } from '@/components/analytics/kit/sparkline';
import { levels } from '@/components/analytics/kit/week-hour-grid';
import { OptionSelect } from '@/components/ui/option-select';
import { linesOf } from '@/lib/analytics/explore/calc';
import { fallColor, type VizData, type VizUnit } from '@/lib/analytics/viz';
import { cn } from '@/lib/utils';
import type { VizProps } from './props';

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-ring/50';
const DAY = 86_400_000;

/** A name cut to about `px` pixels of 12px text. */
const clip = (text: string, px: number) => {
  const most = Math.max(2, Math.floor(px / 7));
  return text.length > most ? `${text.slice(0, most - 1)}…` : text;
};

function Nothing() {
  const t = useTranslations('Analytics.viz');
  return <p role="status" className="py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>;
}

/** Nothing measured, or nothing but zeros: a chart would be an empty frame. */
const flat = (rows: VizProps['data']['rows']) => !rows.some((r) => r.values.some((v) => !!v));

/** Axis text of a unit: short durations, percents as the card writes them, compact money and numbers. */
function useAxis(format: VizProps['format']) {
  const duration = useAxisDuration();
  const number = useFormatter();
  return (unit: VizUnit) => (v: number) =>
    unit === 'duration' ? (v < 0 ? `-${duration(-v)}` : duration(v)) : unit === 'percent' || unit === 'money' ? format(v, unit, true) : number.number(v, { notation: 'compact', maximumFractionDigits: 1 });
}

/** One tab stop over `count` marks: arrows move, Enter opens, Escape clears. */
function useMarks(count: number, pick?: (index: number) => void) {
  const [at, setActive] = useState<number | null>(null);
  const active = at != null && at < count ? at : null;
  const onKey = (event: KeyboardEvent, moves: Record<string, number>) => {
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
  return { active, setActive, onKey };
}

const spoken = (title: string, rows: TipRow[]) => `${title}: ${rows.map((r) => `${r.name} ${r.value}`).join(', ')}`;

export function VizNumber({ data, format, height = 0, target }: VizProps) {
  const t = useTranslations('Analytics.viz.plots');
  const delta = useDelta();
  const one = data.columns.length === 1;
  // One number grows with its card, as far as its width allows.
  const size = Math.round(Math.min(80, Math.max(28, height / 3)));
  return (
    <div className="@container grid gap-4" style={{ gridTemplateColumns: one ? undefined : 'repeat(auto-fit, minmax(min(100%, max(9rem, 30%)), 1fr))' }}>
      {data.columns.map((c, i) => {
        const value = data.totals[i] ?? null;
        const change = delta(value, data.previousTotals?.[i], c.lowerIsBetter);
        const text = format(value, c.unit);
        return (
          <div key={c.key} className="flex min-w-0 flex-col items-start gap-1">
            {!one && <span className="max-w-full truncate text-[13px] font-medium text-muted-foreground">{c.name}</span>}
            <strong style={one ? { fontSize: `clamp(28px, ${(140 / Math.max(3, text.length)).toFixed(1)}cqi, ${size}px)` } : undefined} className="viz-fade text-[28px] leading-tight font-semibold tracking-tight [overflow-wrap:anywhere] text-foreground tabular-nums">{text}</strong>
            <span className="flex flex-wrap items-baseline gap-x-3">
              {one && target != null && <span className="text-[13px] text-muted-foreground tabular-nums">{t('of', { target: format(target, c.unit) })}</span>}
              {change && <DeltaText delta={change} />}
            </span>
            {data.time && <Sparkline values={data.rows.map((r) => r.values[i] ?? null)} className="mt-1" />}
          </div>
        );
      })}
    </div>
  );
}

/** The value of a line drawn over a chart, written no finer than the figures under it. */
const rounded = (v: number, unit: VizUnit) =>
  unit === 'percent' || unit === 'ratio' ? v : unit === 'count' && Math.abs(v) < 10 ? Math.round(v * 10) / 10 : Math.round(v);

export function VizTime({ kind, label, data, format, height = 220, values, legend, target, lines, share, split, onPick }: VizProps & { kind: 'line' | 'area' | 'columns' | 'stacked' }) {
  const t = useTranslations('Analytics.viz.plots');
  const axis = useAxis(format);
  const [ref, width] = useWidth<HTMLDivElement>();
  const unit = data.columns[0]?.unit ?? 'count';
  const bars = kind === 'columns' || kind === 'stacked';
  const n = data.rows.length;
  const whole = kind === 'stacked' && !!share;
  const levels = kind === 'stacked' || split || !lines?.length ? undefined : linesOf(data, data.time ? lines : lines.filter((l) => l !== 'trend')).map((l) => ({
    key: l.kind, values: l.values, label: l.kind === 'trend' ? t('lines.trend') : t(`lines.${l.kind}`, { value: format(rounded(l.values[0], unit), unit) }),
  }));
  // The days ahead follow the last real point of a line; bars show only what happened.
  const outlook = !bars && data.columns.length === 1 ? data.outlook : undefined;
  const next = outlook?.next ?? [];
  // Category names are cut to the room XYChart leaves each one; time labels are short already.
  const inner = Math.max(40, width - 66);
  const every = n <= 6 ? 1 : Math.ceil(n / Math.max(2, Math.floor(inner / 70)));
  const room = (inner / Math.max(1, n)) * every - 4;
  return (
    <div ref={ref} className="min-w-0 space-y-2">
      {flat(data.rows) ? <Nothing /> : <>
      {legend !== false && data.columns.length > 1 && <ColorKey items={data.columns.map((c) => [c.name, c.color])} />}
      <XYChart
        label={label}
        labels={[...data.rows.map((r) => (data.time || !width ? r.label : clip(r.label, room))), ...next.map((d) => d.label)]}
        long={[...data.rows.map((r) => r.long ?? r.label), ...next.map((d) => d.long ?? d.label)]}
        series={data.columns.map((c, i) => ({ key: c.key, name: c.name, color: c.color, values: [...data.rows.map((r) => r.values[i] ?? null), ...next.map((d) => d.value)], area: kind === 'area' }))}
        valued={values}
        band={outlook ? { low: [...outlook.low, ...next.map((d) => d.low)], high: [...outlook.high, ...next.map((d) => d.high)], label: t('usual') } : undefined}
        ahead={next.length || undefined}
        marks={outlook?.odd}
        type={bars ? 'bars' : 'line'}
        stacked={kind === 'stacked'}
        share={whole}
        levels={levels}
        height={height}
        integer={unit === 'count'}
        durations={unit === 'duration'}
        format={(v) => format(v, unit)}
        axisFormat={axis(unit)}
        previous={!bars && data.columns.length === 1 && data.previous ? { [data.columns[0].key]: data.previous.map((row) => row[0] ?? null) } : undefined}
        // A target is an amount, which has no place on an axis of percents.
        reference={target != null && !whole ? { value: target, label: t('target', { value: format(target, unit) }) } : null}
        onPick={onPick ? (i) => onPick(data.rows[i].key) : undefined}
      />
      </>}
    </div>
  );
}

export function VizBars(props: VizProps) {
  if (!props.data.columns.length || flat(props.data.rows)) return <Nothing />;
  return props.data.columns.length === 1 ? <OneBar {...props} /> : <GroupedBars {...props} />;
}

function OneBar({ label, data, format, onPick }: VizProps) {
  const percent = usePercent();
  const first = data.columns[0];
  const total = data.totals[0] ?? data.rows.reduce((sum, r) => sum + (r.values[0] ?? 0), 0);
  const low = Math.min(0, ...data.rows.map((r) => r.values[0] ?? 0));
  return (
    <BarList
      label={label}
      limit={8}
      max={Math.max(0, ...data.rows.map((r) => r.values[0] ?? 0)) || 1}
      low={low}
      rows={data.rows.map((r) => {
        const v = r.values[0] ?? null;
        return {
          key: r.key, name: r.label, value: v ?? 0, text: format(v, first.unit), color: r.color ?? first.color,
          // Rows on both sides of zero are no parts of their sum.
          share: first.additive && low >= 0 ? (v == null ? '' : percent(v, total)) : undefined,
          onClick: onPick ? () => onPick(r.key) : undefined,
        };
      })}
    />
  );
}

function GroupedBars({ label, data, format, legend, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz.plots');
  const tb = useTranslations('Analytics.kit.bars');
  const [all, setAll] = useState(false);
  const shown = all ? data.rows : data.rows.slice(0, 8);
  const { active, setActive, onKey } = useMarks(shown.length, onPick ? (i) => onPick(shown[i].key) : undefined);
  const [ref, width] = useWidth<HTMLDivElement>();
  const low = Math.min(0, ...data.rows.flatMap((r) => r.values.map((v) => v ?? 0)));
  const max = Math.max(0, ...data.rows.flatMap((r) => r.values.map((v) => v ?? 0))) || (low < 0 ? 0 : 1);
  const tipRows = (i: number): TipRow[] => data.columns.map((c, j) => ({ color: c.color, name: c.name, value: format(shown[i].values[j] ?? null, c.unit) }));
  const title = (i: number) => shown[i].long ?? shown[i].label;
  return (
    <div className="space-y-3">
      {legend !== false && <ColorKey items={data.columns.map((c) => [c.name, c.color])} />}
      <div ref={ref} className="relative">
        <div role="group" tabIndex={0} aria-label={t('aria', { label, count: shown.length })}
          onKeyDown={(e) => onKey(e, { ArrowDown: 1, ArrowUp: -1 })}
          onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)} className={cn('grid gap-1 rounded-lg', FOCUS)}>
          {shown.map((r, i) => (
            <div key={r.key} onPointerEnter={() => setActive(i)}
              onClick={onPick ? () => onPick(r.key) : undefined}
              className={cn('relative grid min-h-6 gap-[2px] rounded-lg px-2 py-1.5 transition-colors duration-150', active === i && 'bg-muted', onPick && 'cursor-pointer')}>
              {active === i && <Tooltip x={width / 2} y={12} width={width} title={title(i)} rows={tipRows(i)} />}
              <span className="truncate text-[13px]">{r.label}</span>
              {data.columns.map((c, j) => {
                const v = r.values[j] ?? null;
                const span = barSpan(v ?? 0, low, max);
                return (
                  <span key={c.key} className="flex items-center gap-2">
                    <span aria-hidden className="relative h-1.5 min-w-0 flex-1">
                      <i className={cn('viz-grow-x block h-full rounded-full', !!v && 'min-w-[2px]')}
                        style={{ marginInlineStart: `${span.start}%`, width: `${span.width}%`, background: c.color, '--i': Math.min(i, 16) } as CSSProperties} />
                      {low < 0 && <ZeroLine low={low} high={max} />}
                    </span>
                    <span className="min-w-12 text-end text-xs whitespace-nowrap text-muted-foreground tabular-nums">{format(v, c.unit)}</span>
                  </span>
                );
              })}
            </div>
          ))}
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

export function VizScatter(props: VizProps) {
  const { columns, rows } = props.data;
  return columns[1] && !flat(rows) && rows.some((r) => r.values[0] != null && r.values[1] != null) ? <Scatter {...props} /> : <Nothing />;
}

function Scatter({ label, data, format, height = 260, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz.plots');
  const axis = useAxis(format);
  const [ref, width] = useWidth<HTMLDivElement>();
  const [cx, cy] = data.columns;
  // Only rows with both figures have a place, ordered left to right for the arrow keys.
  const points = data.rows.flatMap((r) => (r.values[0] == null || r.values[1] == null ? [] : [{ row: r, x: r.values[0], y: r.values[1] }])).sort((a, b) => a.x - b.x);
  const { active, setActive, onKey } = useMarks(points.length, onPick ? (i) => onPick(points[i].row.key) : undefined);

  const ticksOf = (unit: VizUnit, values: number[]) =>
    axisTicks(Math.min(0, ...values), Math.max(0, ...values), (v) => (unit === 'duration' ? niceDurationMax(v) : niceMax(v, unit === 'count')));
  const tx = ticksOf(cx.unit, points.map((p) => p.x)), ty = ticksOf(cy.unit, points.map((p) => p.y));
  const pl = 56, pr = 12, pt = 28, pb = 44;
  const iw = Math.max(40, width - pl - pr), ih = height - pt - pb, base = pt + ih;
  const X = (v: number) => pl + ((v - tx[0]) / (tx[tx.length - 1] - tx[0])) * iw;
  const Y = (v: number) => base - ((v - ty[0]) / (ty[ty.length - 1] - ty[0])) * ih;
  const tipRows = (i: number): TipRow[] => [
    { color: cx.color, name: cx.name, value: format(points[i].x, cx.unit) },
    { color: cy.color, name: cy.name, value: format(points[i].y, cy.unit) },
  ];
  const title = (i: number) => points[i].row.long ?? points[i].row.label;
  const nearest = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    let best: number | null = null, reach = 24;
    points.forEach((p, i) => {
      const d = Math.hypot(e.clientX - box.left - X(p.x), e.clientY - box.top - Y(p.y));
      if (d <= reach) { best = i; reach = d; }
    });
    setActive(best);
  };
  const text = 'fill-muted-foreground text-xs tabular-nums';
  return (
    <div ref={ref} dir="ltr" className="relative min-w-0" style={{ minHeight: height }}>
      {width > 0 && (
        <svg width={width} height={height} tabIndex={0} role="group" aria-label={t('scatter', { label, x: cx.name, y: cy.name, count: points.length })}
          className={cn('block touch-pan-y rounded-md', FOCUS, onPick && active != null && 'cursor-pointer')}
          onPointerMove={nearest} onPointerDown={nearest}
          onPointerLeave={(e) => { if (e.pointerType !== 'touch') setActive(null); }}
          onBlur={() => setActive(null)}
          onKeyDown={(e) => onKey(e, { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 })}
          onClick={onPick && active != null ? () => onPick(points[active].row.key) : undefined}>
          {ty.map((v) => (
            <g key={v}>
              <line x1={pl} x2={width - pr} y1={Y(v)} y2={Y(v)} className="stroke-border" strokeDasharray={v ? '2 4' : undefined} />
              <text x={pl - 8} y={Y(v) + 4} textAnchor="end" className={text}>{axis(cy.unit)(v)}</text>
            </g>
          ))}
          {tx[0] < 0 && <line x1={X(0)} x2={X(0)} y1={pt} y2={base} className="stroke-border" />}
          {tx.map((v, i) => (iw >= 260 || (i - tx.indexOf(0)) % 2 === 0) && (
            <text key={v} x={X(v)} y={base + 16} textAnchor={i === tx.length - 1 ? 'end' : 'middle'} className={text}>{axis(cx.unit)(v)}</text>
          ))}
          <text x={0} y={12} className={cn(text, 'font-medium')}>{clip(cy.name, width)}</text>
          <text x={width - pr} y={height - 6} textAnchor="end" className={cn(text, 'font-medium')}>{clip(cx.name, width - pr)}</text>
          {points.map((p, i) => (
            <circle key={p.row.key} cx={X(p.x)} cy={Y(p.y)} r={active === i ? 7 : 5} strokeWidth={2} className="viz-fade stroke-grouped-surface"
              style={{ fill: p.row.color ?? cx.color, transition: 'r 150ms', '--i': Math.min(i, 40) } as CSSProperties} />
          ))}
        </svg>
      )}
      {active != null && width > 0 && <Tooltip x={X(points[active].x)} y={Y(points[active].y)} width={width} title={title(active)} rows={tipRows(active)} />}
      <p className="sr-only" aria-live="polite">{active == null ? '' : spoken(title(active), tipRows(active))}</p>
    </div>
  );
}

// The same five steps as the week grid, in the column's own colour.
const SHADES = [0, 14, 32, 54, 76, 98];
export const shade = (color: string, level: number) => `color-mix(in srgb, ${color} ${SHADES[level]}%, var(--muted))`;

const dayOf = (key: string) => Date.parse(`${key}T00:00:00Z`);

export function VizCalendar(props: VizProps) {
  return props.data.columns.length && !flat(props.data.rows) && props.data.rows.some((r) => Number.isFinite(dayOf(r.key))) ? <Calendar {...props} /> : <Nothing />;
}

function Calendar({ label, data, format, legend, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz.plots');
  const date = useFormatter();
  const dayLabel = useDayLabel();
  const [ref, width] = useWidth<HTMLDivElement>();
  const byDay = new Map(data.rows.map((r) => [dayOf(r.key), r]));
  const stamps = [...byDay.keys()].filter(Number.isFinite).sort((a, b) => a - b);
  const first = stamps[0], last = stamps[stamps.length - 1];
  const monday = (ms: number) => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
  const weeks = Math.round((monday(last) - monday(first)) / (7 * DAY)) + 1;
  const gutter = 36, head = 18;
  const least = onPick ? 24 : 14;
  const avail = Math.max(least, width - gutter);
  const pitch = Math.max(least, Math.min(26, Math.floor(avail / Math.max(1, weeks))));
  const fit = Math.min(weeks, Math.floor(avail / pitch));
  // The most recent weeks that fit; nothing scrolls sideways.
  const start = monday(last) - (fit - 1) * 7 * DAY;
  const from = Math.max(first, start);
  const days = Array.from({ length: Math.round((last - from) / DAY) + 1 }, (_, i) => from + i * DAY);
  const { active, setActive, onKey } = useMarks(days.length, onPick ? (i) => { const r = byDay.get(days[i]); if (r) onPick(r.key); } : undefined);
  const column = data.columns[0];
  const level = levels([data.rows.map((r) => r.values[0] ?? null)]);
  const place = (ms: number) => {
    const n = Math.round((ms - start) / DAY);
    return { x: gutter + Math.floor(n / 7) * pitch, y: head + (n % 7) * pitch };
  };
  const long = (ms: number) => byDay.get(ms)?.long ?? date.dateTime(new Date(ms), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const tipRows = (ms: number): TipRow[] => [{ color: column.color, name: column.name, value: format(byDay.get(ms)?.values[0] ?? null, column.unit) }];
  // A month is named over its first week, where there is room after the name before it.
  const months: { x: number; name: string }[] = [];
  days.forEach((ms, i) => {
    if (i && new Date(ms).getUTCDate() !== 1) return;
    const { x } = place(ms);
    const month = { x, name: date.dateTime(new Date(ms), { month: 'short', timeZone: 'UTC' }) };
    if (!months.length || x - months[months.length - 1].x >= 36) months.push(month);
    // A first month of only a few days gives its place to the one that follows.
    else if (months.length === 1) months[0] = month;
  });
  const current = active == null ? null : days[active];
  const height = head + 7 * pitch;
  return (
    <div ref={ref} dir="ltr" className="relative min-w-0">
      {width > 0 && (
        <svg width={width} height={height} tabIndex={0} role="group"
          aria-label={t('calendar', { label, count: days.length, from: long(days[0]), to: long(days[days.length - 1]) })}
          className={cn('block overflow-visible rounded-md', FOCUS)}
          onKeyDown={(e) => onKey(e, { ArrowRight: 7, ArrowLeft: -7, ArrowDown: 1, ArrowUp: -1 })}
          onPointerLeave={(e) => { if (e.pointerType !== 'touch') setActive(null); }}
          onBlur={() => setActive(null)}>
          {[0, 2, 4].map((d) => <text key={d} x={0} y={head + d * pitch + pitch / 2 + 3} className="fill-muted-foreground text-xs">{dayLabel(d)}</text>)}
          {months.map((m) => <text key={m.x} x={Math.min(m.x, width - 28)} y={12} className="fill-muted-foreground text-xs">{m.name}</text>)}
          {days.map((ms, i) => {
            const { x, y } = place(ms);
            const row = byDay.get(ms);
            const v = row?.values[0] ?? null;
            return (
              <rect key={ms} x={x} y={y} width={pitch - 2} height={pitch - 2} rx={4}
                className={cn('viz-fade transition-opacity duration-150', v == null && 'stroke-border', active === i && 'stroke-foreground', onPick && row && 'cursor-pointer')}
                strokeWidth={active === i ? 2 : 1}
                style={{ fill: v == null ? 'transparent' : shade(column.color, level(v)), '--i': Math.min(Math.floor(i / 7), 40) } as CSSProperties}
                onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)}
                onClick={onPick && row ? () => onPick(row.key) : undefined} />
            );
          })}
        </svg>
      )}
      {current != null && width > 0 && <Tooltip x={place(current).x + pitch / 2} y={place(current).y + 8} width={width} title={long(current)} rows={tipRows(current)} />}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{width > 0 && fit < weeks ? t('recentWeeks', { count: fit }) : ''}</span>
        {legend !== false && (
          <span aria-hidden className="ms-auto flex items-center gap-[2px]">
            <span className="me-1">{t('less')}</span>
            {[1, 2, 3, 4, 5].map((l) => <i key={l} className="size-3 rounded-[3px]" style={{ background: shade(column.color, l) }} />)}
            <span className="ms-1">{t('more')}</span>
          </span>
        )}
      </div>
      <p className="sr-only" aria-live="polite">{current == null ? '' : spoken(long(current), tipRows(current))}</p>
    </div>
  );
}

/** Adds the sum of the parts to every row and to the totals, as a last column. */
export function withTotal(data: VizData, name: string): VizData {
  const sum = (values: (number | null)[]) => (values.some((v) => v != null) ? values.reduce<number>((all, v) => all + (v ?? 0), 0) : null);
  // A row may be shorter than the columns; the total has its place after all of them.
  const add = (values: (number | null)[]) => { const all = data.columns.map((_, i) => values[i] ?? null); return [...all, sum(all)]; };
  return {
    ...data,
    columns: [...data.columns, { ...data.columns[0], key: '__total', name }],
    rows: data.rows.map((r) => ({ ...r, values: add(r.values) })),
    totals: add(data.totals),
  };
}

/** How each column marks its values: the part of the longest bar, and a shade from 0 to 5. The parts of one figure share a scale. */
export function cellScales({ columns, rows }: Pick<VizData, 'columns' | 'rows'>, split = false): { part: (v: number) => number; level: (v: number) => number }[] {
  const scale = (values: (number | null)[]) => {
    const most = Math.max(0, ...values.map((v) => Math.abs(v ?? 0)));
    return { part: (v: number) => (most ? Math.abs(v) / most : 0), level: levels([values]) };
  };
  const own = columns.map((_, j) => rows.map((r) => r.values[j] ?? null));
  if (!split) return own.map(scale);
  const shared = scale(own.flat());
  return own.map(() => shared);
}

/** Room for one column of a table. */
const COLUMN = 130;

/** Whether the rows turn into blocks: by the card's own width, not the screen's. The parts of one figure scroll instead, as long as the name and two of them fit. */
export const tableStacks = (width: number, heads: number, split = false) => width > 0 && width < (split ? Math.min(3, heads) : heads) * COLUMN;

export function VizTable({ label, data: given, format, cells: look = 'plain', split, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz.plots');
  // Medians and rates of the parts have no sum.
  const summed = !!split && given.columns.length > 1 && given.columns.every((c) => c.additive);
  const data = summed ? withTotal(given, t('total')) : given;
  // The column of totals is not marked: it would outweigh every part.
  const scales = look === 'plain' ? [] : cellScales(given, split);
  const [ref, width] = useWidth<HTMLDivElement>();
  // Column -1 is the name; no sort keeps the order the rows came in.
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const stacked = tableStacks(width, data.columns.length + 1, split);
  const scrolls = !!split && !stacked;
  const heads = [data.time ? t('date') : t('name'), ...data.columns.map((c) => c.name)];
  const rows = sort ? [...data.rows].sort((a, b) => {
    if (sort.col < 0) return (data.time ? a.key.localeCompare(b.key) : a.label.localeCompare(b.label)) * sort.dir;
    const x = a.values[sort.col] ?? null, y = b.values[sort.col] ?? null;
    // Rows with nothing to measure stay at the end both ways.
    return x == null || y == null ? Number(x == null) - Number(y == null) : (x - y) * sort.dir;
  }) : data.rows;
  const toggle = (col: number) => setSort((s) => ({ col, dir: s?.col === col ? (s.dir === 1 ? -1 : 1) : col < 0 ? 1 : -1 }));

  const tr = cn('border-t border-separator', stacked && 'block px-1 py-2');
  // The names stay in view while the parts scroll under them.
  const pinned = scrolls && 'sticky start-0 z-10 bg-grouped-surface';
  const td = (i: number) => cn(
    look !== 'plain' && (i ? cn('relative isolate', stacked && 'px-1.5') : stacked && 'px-1.5'),
    !i && pinned && cn(pinned, 'transition-colors duration-150 group-hover/row:bg-[color-mix(in_srgb,var(--muted)_50%,var(--grouped-surface))]'),
    !stacked ? cn('px-2 py-2', i ? 'text-end whitespace-nowrap tabular-nums' : 'truncate text-start')
      : i ? 'flex justify-between gap-4 py-0.5 text-end text-[13px] tabular-nums before:min-w-0 before:truncate before:text-muted-foreground before:content-[attr(data-label)]'
        : 'block pb-1 font-medium [overflow-wrap:anywhere]',
  );
  // Behind the value. Shades stop at under half of the colour, so the text on them stays readable in light and dark.
  const mark = (j: number, v: number | null) => {
    if (!v || !scales[j]) return null;
    const color = look === 'bars' && v < 0 ? fallColor(data.columns[j].color) : data.columns[j].color;
    const strength = look === 'bars' ? 24 : Math.round(SHADES[scales[j].level(v)] * 0.45);
    return (
      <i aria-hidden data-mark={look} className={cn('absolute -z-10 rounded-[4px]', look === 'bars' ? 'inset-y-1 start-1' : 'inset-px')}
        style={{ background: `color-mix(in srgb, ${color} ${strength}%, transparent)`, width: look === 'bars' ? `calc((100% - 0.5rem) * ${scales[j].part(v).toFixed(3)})` : undefined }} />
    );
  };
  const cells = (first: ReactNode, values: (number | null)[], marked = false) => [
    <td key="name" role="cell" className={td(0)}>{first}</td>,
    ...data.columns.map((c, j) => <td key={c.key} role="cell" data-label={c.name} className={td(j + 1)}>{marked && mark(j, values[j] ?? null)}{format(values[j] ?? null, c.unit)}</td>),
  ];
  return (
    <div ref={ref} data-wide-table={scrolls || undefined} className={cn('min-w-0', scrolls && 'slim-scroll overflow-x-auto [&::-webkit-scrollbar]:h-1')}>
      {stacked && (
        <div className="flex items-center gap-2 pb-2 text-[13px] text-muted-foreground">
          <span aria-hidden>{t('sortBy')}</span>
          <OptionSelect aria-label={t('sortBy')} value={String(sort?.col ?? -1)} fit
            onValueChange={(key) => setSort({ col: Number(key), dir: Number(key) < 0 ? 1 : -1 })}
            options={heads.map((name, i) => ({ value: String(i - 1), label: name }))} />
        </div>
      )}
      <table role="table" className={cn('w-full text-sm', stacked ? 'block' : 'table-fixed')} style={{ minWidth: scrolls ? heads.length * COLUMN : undefined }}>
        <caption className="sr-only">{label}</caption>
        <thead role="rowgroup" className={cn(stacked && 'sr-only')}>
          <tr role="row" className="text-xs text-muted-foreground">
            {heads.map((name, i) => {
              const on = sort?.col === i - 1;
              const Mark = on && sort.dir < 0 ? ChevronDown : ChevronUp;
              return (
                <th key={i} role="columnheader" scope="col" aria-sort={on ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}
                  className={cn('px-2 py-2 font-medium', i ? 'text-end' : 'text-start', !i && pinned)}>
                  <button type="button" onClick={() => toggle(i - 1)}
                    className={cn('group/sort inline-flex min-h-6 max-w-full items-center gap-1 rounded hover:text-foreground', FOCUS, on && 'font-semibold text-foreground')}>
                    <span className="truncate">{name}</span>
                    <Mark aria-hidden className={cn('size-3 shrink-0', !on && 'opacity-0 group-hover/sort:opacity-50')} strokeWidth={2.5} />
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody role="rowgroup" className={cn(stacked && 'block')}>
          {rows.map((r) => (
            <tr key={r.key} role="row" onClick={onPick ? () => onPick(r.key) : undefined}
              className={cn(tr, 'group/row transition-colors duration-150 hover:bg-muted/50', onPick && 'cursor-pointer')}>
              {cells(onPick
                ? <button type="button" title={r.long ?? r.label} className={cn('min-h-6 max-w-full truncate rounded text-start', FOCUS)}>{r.label}</button>
                : <span title={r.long ?? r.label}>{r.label}</span>, r.values, true)}
            </tr>
          ))}
        </tbody>
        <tfoot role="rowgroup" className={cn(stacked && 'block')}>
          <tr role="row" className={cn(tr, 'font-semibold')}>{cells(t('total'), data.totals)}</tr>
        </tfoot>
      </table>
    </div>
  );
}
