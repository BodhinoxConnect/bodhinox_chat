'use client';

/**
 * Charts of parts and levels: pie and donut, treemap, funnel, radar and gauge. Each is one tab stop: the arrow keys
 * move through the marks, Enter opens one, Escape clears. The current mark shows in a tooltip and is read aloud.
 */

import { useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslations } from 'next-intl';

import { ColorKey, niceDurationMax, niceMax, Tooltip, useWidth, type TipRow } from '@/components/analytics/insights/charts';
import { usePercent } from '@/components/analytics/insights/format';
import { VIZ_COLORS, type VizRow, type VizUnit } from '@/lib/analytics/viz';
import { cn } from '@/lib/utils';
import type { VizProps } from './props';

const TURN = 2 * Math.PI;
const rowColor = (row: VizRow, i: number) => row.color ?? VIZ_COLORS[i % VIZ_COLORS.length];

/* ---- Geometry ---- */

/** A slice from `from` to `to` radians, clockwise from 12 o'clock; `hole` is the inner radius (0 = pie). */
export function slicePath(c: number, r: number, hole: number, from: number, to: number): string {
  const at = (radius: number, a: number) => `${(c + radius * Math.sin(a)).toFixed(2)} ${(c - radius * Math.cos(a)).toFixed(2)}`;
  // One arc cannot close on itself, so a whole circle is two halves (the hole is cut by the even-odd rule).
  if (to - from >= TURN - 1e-6) {
    const ring = (radius: number) => `M${at(radius, 0)}A${radius} ${radius} 0 1 1 ${at(radius, Math.PI)}A${radius} ${radius} 0 1 1 ${at(radius, 0)}Z`;
    return ring(r) + (hole ? ring(hole) : '');
  }
  const large = to - from > Math.PI ? 1 : 0;
  const outer = `M${at(r, from)}A${r} ${r} 0 ${large} 1 ${at(r, to)}`;
  return hole ? `${outer}L${at(hole, to)}A${hole} ${hole} 0 ${large} 0 ${at(hole, from)}Z` : `${outer}L${c} ${c}Z`;
}

export interface Rect { x: number; y: number; w: number; h: number }

/** Squarified treemap: one rectangle per value, in order. Values are above zero, largest first. */
export function squarify(values: number[], width: number, height: number): Rect[] {
  const total = values.reduce((a, b) => a + b, 0);
  if (!total || width <= 0 || height <= 0) return [];
  const areas = values.map((v) => (v / total) * width * height);
  const out: Rect[] = [];
  let x = 0, y = 0, w = width, h = height, i = 0;
  while (i < areas.length) {
    const side = Math.min(w, h);
    const worst = (end: number) => {
      const row = areas.slice(i, end);
      const sum = row.reduce((a, b) => a + b, 0);
      return Math.max((side * side * Math.max(...row)) / (sum * sum), (sum * sum) / (side * side * Math.min(...row)));
    };
    let end = i + 1;
    while (end < areas.length && worst(end + 1) <= worst(end)) end++;
    const sum = areas.slice(i, end).reduce((a, b) => a + b, 0);
    const thick = sum / side;
    let used = 0;
    for (; i < end; i++) {
      const long = areas[i] / thick;
      out.push(w >= h ? { x, y: y + used, w: thick, h: long } : { x: x + used, y, w: long, h: thick });
      used += long;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
  }
  return out;
}

/** Where a gauge's arc ends: the target, or a round number above the value and the period before. */
export function gaugeEnd(value: number | null, previous: number | null, target: number | null, unit: VizUnit): number {
  if (target != null && target > 0) return target;
  const top = Math.max(0, value ?? 0, previous ?? 0);
  if (unit === 'percent' && top <= 100) return 100;
  return unit === 'duration' ? niceDurationMax(top) : niceMax(top, unit === 'count');
}

/* ---- Shared behaviour ---- */

/** The current mark of a chart and the keys that move it. */
export function useMarks(count: number, pick?: (index: number) => void) {
  const [active, setActive] = useState<number | null>(null);
  const [rtl, setRtl] = useState(false);
  const at = active != null && active < count ? active : null;
  const read = (el: Element) => setRtl(getComputedStyle(el).direction === 'rtl');
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const forward = rtl ? 'ArrowLeft' : 'ArrowRight';
    const back = rtl ? 'ArrowRight' : 'ArrowLeft';
    const step = event.key === forward || event.key === 'ArrowDown' ? 1 : event.key === back || event.key === 'ArrowUp' ? -1 : 0;
    if (step && count) {
      event.preventDefault();
      setActive(((at ?? (step > 0 ? -1 : 0)) + step + count) % count);
    } else if (event.key === 'Escape') setActive(null);
    else if ((event.key === 'Enter' || event.key === ' ') && pick && at != null) {
      event.preventDefault();
      pick(at);
    }
  };
  return { at, setActive, rtl, read, onKeyDown };
}

export function Frame({ marks, summary, announce, boxRef, children }: {
  marks: ReturnType<typeof useMarks>;
  summary: string;
  announce: string;
  boxRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const t = useTranslations('Analytics.viz');
  return (
    <div ref={boxRef} role="group" tabIndex={0} aria-roledescription={t('parts.roleDescription')} aria-label={summary}
      className="relative min-w-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      onKeyDown={marks.onKeyDown}
      onPointerEnter={(e) => marks.read(e.currentTarget)}
      onPointerLeave={(e) => { if (e.pointerType !== 'touch') marks.setActive(null); }}
      onFocus={(e) => { marks.read(e.currentTarget); if (e.currentTarget.matches(':focus-visible')) marks.setActive(marks.at ?? 0); }}
      onBlur={() => marks.setActive(null)}>
      {children}
      <p className="sr-only" aria-live="polite">{announce}</p>
    </div>
  );
}

function Empty() {
  const t = useTranslations('Analytics.viz');
  return <p className="py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>;
}

export const spoken = (title: string, rows: TipRow[]) => `${title}: ${rows.map((r) => `${r.name} ${r.value}`).join(', ')}`;
const hasParts = (rows: VizRow[]) => rows.some((r) => (r.values[0] ?? 0) > 0);

/* ---- Pie and donut ---- */

export function VizPie({ hole, ...props }: VizProps & { hole: boolean }) {
  return props.data.columns.length && hasParts(props.data.rows) ? <Pie hole={hole} {...props} /> : <Empty />;
}

function Pie({ hole, label, data, format, height = 240, legend = true, onPick }: VizProps & { hole: boolean }) {
  const t = useTranslations('Analytics.viz');
  const percent = usePercent();
  const [ref, width] = useWidth<HTMLDivElement>();
  const unit = data.columns[0].unit;
  const rows = data.rows.map((row, i) => ({ ...row, value: row.values[0], color: rowColor(row, i) }));
  const parts = rows.filter((r) => (r.value ?? 0) > 0);
  const sum = parts.reduce((a, r) => a + r.value!, 0);
  const marks = useMarks(parts.length, onPick && ((i) => onPick(parts[i].key)));
  const { at } = marks;

  const beside = legend && width >= 420;
  const size = Math.max(0, Math.min(height, beside ? width * 0.5 : width));
  const c = size / 2, r = Math.max(0, c - 2), inner = hole ? r * 0.64 : 0;
  const ends = parts.map((_, i) => (parts.slice(0, i + 1).reduce((a, p) => a + p.value!, 0) / sum) * TURN);
  const slices = parts.map((p, i) => ({ ...p, from: i ? ends[i - 1] : 0, to: ends[i] }));
  const point = (a: number, radius: number) => [c + radius * Math.sin(a), c - radius * Math.cos(a)] as const;
  const labelAt = hole ? (r + inner) / 2 : r * 0.66;

  const total = format(data.totals[0] ?? sum, unit);
  const tip = (i: number): TipRow[] => [{ color: parts[i].color, name: format(parts[i].value, unit), value: percent(parts[i].value!, sum) }];
  const current = at == null ? null : parts[at];
  const summary = t('parts.summary', { label, items: rows.map((row) => `${row.long ?? row.label} ${format(row.value, unit)}`).join(', ') });
  const tipAt = at == null ? null : point((slices[at].from + slices[at].to) / 2, labelAt);

  return (
    <Frame boxRef={ref} marks={marks} summary={summary} announce={current ? spoken(current.long ?? current.label, tip(at!)) : ''}>
      <div className={cn('flex items-center gap-4', beside ? 'flex-row' : 'flex-col')}>
        {width > 0 && (
          <div className="relative shrink-0" style={{ width: size, height: size }}>
            <div dir="ltr">
              <svg width={size} height={size} aria-hidden className="viz-fade block overflow-visible">
                {slices.map((s, i) => (
                  <path key={s.key} d={slicePath(c, r, inner, s.from, s.to)} fillRule="evenodd" strokeWidth={2} strokeLinejoin="round"
                    className={cn('stroke-grouped-surface transition-opacity duration-150', at != null && at !== i && 'opacity-40', onPick && 'cursor-pointer')}
                    style={{ fill: s.color }}
                    onPointerEnter={() => marks.setActive(i)}
                    onClick={onPick && (() => onPick(s.key))} />
                ))}
                {!legend && slices.map((s) => {
                  if ((s.to - s.from) * labelAt < 40 || r - inner < 22) return null;
                  const [x, y] = point((s.from + s.to) / 2, labelAt);
                  return <text key={s.key} x={x} y={y + 4} textAnchor="middle" strokeWidth={4} paintOrder="stroke" className="pointer-events-none fill-foreground stroke-grouped-surface text-xs font-semibold tabular-nums">{percent(s.value!, sum)}</text>;
                })}
                {hole && (
                  <>
                    <text x={c} y={c + 2} textAnchor="middle" className="fill-foreground font-semibold tabular-nums"
                      style={{ fontSize: Math.max(12, Math.min(24, (2 * inner - 12) / (total.length * 0.6))) }}>{total}</text>
                    <text x={c} y={c + 18} textAnchor="middle" className="fill-muted-foreground text-xs">{t('parts.total')}</text>
                  </>
                )}
              </svg>
            </div>
            {current && tipAt && <Tooltip x={tipAt[0]} y={tipAt[1]} width={size} title={current.long ?? current.label} rows={tip(at!)} foot={onPick ? t('parts.pick') : undefined} />}
          </div>
        )}
        {legend && (
          <ul className={cn('grid min-w-0', beside ? 'flex-1' : 'w-full')}>
            {rows.map((row) => {
              const i = parts.findIndex((p) => p.key === row.key);
              return (
                <li key={row.key} onPointerEnter={() => marks.setActive(i < 0 ? null : i)} onClick={onPick && i >= 0 ? () => onPick(row.key) : undefined}
                  className={cn('flex min-h-7 items-center gap-2 rounded-md px-2 text-[13px] transition-colors duration-150', at != null && at === i && 'bg-muted', onPick && i >= 0 && 'cursor-pointer')}>
                  <i aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ background: row.color }} />
                  <span className="min-w-0 flex-1 truncate" title={row.long ?? row.label}>{row.label}</span>
                  <b className="font-semibold tabular-nums">{format(row.value, unit)}</b>
                  <span className="w-11 shrink-0 text-end text-xs text-muted-foreground tabular-nums">{row.value == null ? '' : percent(row.value, sum)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Frame>
  );
}

/* ---- Treemap ---- */

export function VizTreemap(props: VizProps) {
  return props.data.columns.length && hasParts(props.data.rows) ? <Treemap {...props} /> : <Empty />;
}

function Treemap({ label, data, format, height = 240, values = true, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const percent = usePercent();
  const [ref, width] = useWidth<HTMLDivElement>();
  const unit = data.columns[0].unit;
  const parts = data.rows
    .map((row, i) => ({ ...row, value: row.values[0] ?? 0, color: rowColor(row, i) }))
    .filter((r) => r.value > 0)
    .sort((a, b) => Number(a.key === 'other') - Number(b.key === 'other') || b.value - a.value);
  const sum = parts.reduce((a, r) => a + r.value, 0);
  const marks = useMarks(parts.length, onPick && ((i) => onPick(parts[i].key)));
  const { at } = marks;
  const rects = squarify(parts.map((p) => p.value), width, height);

  const tip = (i: number): TipRow[] => [{ color: parts[i].color, name: format(parts[i].value, unit), value: percent(parts[i].value, sum) }];
  const current = at == null ? null : parts[at];
  const rect = at == null ? undefined : rects[at];
  const summary = t('parts.summary', { label, items: data.rows.map((p) => `${p.long ?? p.label} ${format(p.values[0], unit)}`).join(', ') });

  return (
    <Frame boxRef={ref} marks={marks} summary={summary} announce={current ? spoken(current.long ?? current.label, tip(at!)) : ''}>
      <div aria-hidden className="viz-fade relative overflow-hidden" style={{ height }}>
        {rects.map((b, i) => {
          const p = parts[i];
          return (
            <div key={p.key} onPointerEnter={() => marks.setActive(i)} onClick={onPick && (() => onPick(p.key))}
              className={cn('absolute overflow-hidden rounded-md border-s-[3px] text-start text-xs leading-4 text-foreground transition-opacity duration-150', at != null && at !== i && 'opacity-50', onPick && 'cursor-pointer')}
              style={{ insetInlineStart: b.x + 1, top: b.y + 1, width: Math.max(0, b.w - 2), height: Math.max(0, b.h - 2), borderColor: p.color, background: `color-mix(in srgb, ${p.color} 22%, var(--card))` }}>
              {b.w >= 48 && b.h >= 26 && (
                <div className="px-1.5 py-1">
                  <span className="block truncate font-medium">{p.label}</span>
                  {values && b.h >= 42 && <span className="block truncate tabular-nums">{format(p.value, unit)}</span>}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {current && rect && (
        <Tooltip x={marks.rtl ? width - rect.x - rect.w / 2 : rect.x + rect.w / 2} y={rect.y + rect.h / 2} width={width}
          title={current.long ?? current.label} rows={tip(at!)} foot={onPick ? t('parts.pick') : undefined} />
      )}
    </Frame>
  );
}

/* ---- Funnel ---- */

export function VizFunnel(props: VizProps) {
  return props.data.columns.length && hasParts(props.data.rows) ? <Funnel {...props} /> : <Empty />;
}

function Funnel({ label, data, format, height, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const percent = usePercent();
  const [ref, width] = useWidth<HTMLDivElement>();
  const column = data.columns[0];
  // Largest first; rows with nothing to measure go last.
  const steps = [...data.rows].sort((a, b) => (b.values[0] ?? -Infinity) - (a.values[0] ?? -Infinity));
  const first = steps[0].values[0] ?? 0;
  const marks = useMarks(steps.length, onPick && ((i) => onPick(steps[i].key)));
  const { at } = marks;
  const bar = height ? Math.max(10, Math.min(32, height / steps.length - 32)) : 28;

  const color = (row: VizRow) => row.color ?? column.color;
  const share = (v: number | null) => (v == null ? '' : percent(v, first));
  const tip = (i: number): TipRow[] => [{ color: color(steps[i]), name: format(steps[i].values[0], column.unit), value: share(steps[i].values[0]) }];
  const current = at == null ? null : steps[at];
  const summary = t('parts.summary', { label, items: steps.map((s) => `${s.long ?? s.label} ${format(s.values[0], column.unit)}`).join(', ') });

  return (
    <Frame boxRef={ref} marks={marks} summary={summary} announce={current ? spoken(current.long ?? current.label, tip(at!)) : ''}>
      <ol className="grid gap-2">
        {steps.map((s, i) => {
          const value = s.values[0];
          return (
            <li key={s.key} onPointerEnter={() => marks.setActive(i)} onClick={onPick && (() => onPick(s.key))}
              className={cn('grid gap-1 rounded-md transition-opacity duration-150', at != null && at !== i && 'opacity-50', onPick && 'cursor-pointer')}>
              <span className="flex h-5 items-baseline gap-2 text-[13px]">
                <span className="min-w-0 flex-1 truncate" title={s.long ?? s.label}>{s.label}</span>
                <b className="font-semibold tabular-nums">{format(value, column.unit)}</b>
                <span className="w-11 shrink-0 text-end text-xs text-muted-foreground tabular-nums">{share(value)}</span>
              </span>
              <span aria-hidden className="block" style={{ height: bar }}>
                {value != null && value > 0 && (
                  <i className="viz-step mx-auto block h-full min-w-1 rounded-md" style={{ width: `${Math.min(100, (value / first) * 100).toFixed(1)}%`, background: color(s), transformOrigin: 'center', '--i': Math.min(i, 8) } as CSSProperties} />
                )}
              </span>
            </li>
          );
        })}
      </ol>
      {current && width > 0 && (
        <Tooltip x={width / 2} y={at! * (20 + 4 + bar + 8) + 28} width={width} title={current.long ?? current.label} rows={tip(at!)} foot={onPick ? t('parts.pick') : undefined} />
      )}
    </Frame>
  );
}

/* ---- Radar ---- */

export function VizRadar(props: VizProps) {
  const rows = props.data.rows.slice(0, 12);
  return rows.length >= 3 && rows.some((r) => r.values.some((v) => (v ?? 0) > 0)) ? <Radar {...props} /> : <Empty />;
}

function Radar({ label, data, format, height = 260, legend = true, onPick }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const [ref, width] = useWidth<HTMLDivElement>();
  const rows = data.rows.slice(0, 12);
  const columns = data.columns.map((c, j) => ({ ...c, color: c.color || VIZ_COLORS[j % VIZ_COLORS.length] }));
  const unit = columns[0].unit;
  const n = rows.length;
  const marks = useMarks(n, onPick && ((i) => onPick(rows[i].key)));
  const { at } = marks;
  const top = Math.max(0, ...rows.flatMap((r) => r.values.map((v) => v ?? 0)));
  const max = unit === 'duration' ? niceDurationMax(top) : niceMax(top, unit === 'count');

  const nameWidth = Math.min(112, width * 0.26);
  const cx = width / 2, cy = height / 2;
  const R = Math.max(20, Math.min(width / 2 - nameWidth - 8, height / 2 - 26));
  const angle = (i: number) => (i / n) * TURN;
  const point = (i: number, radius: number) => [cx + radius * Math.sin(angle(i)), cy - radius * Math.cos(angle(i))] as const;
  const spot = (i: number, v: number) => point(i, (Math.min(Math.max(0, v), max) / max) * R).map((p) => p.toFixed(1)).join(' ');
  const nearest = (e: { clientX: number; clientY: number; currentTarget: Element }) => {
    const box = e.currentTarget.getBoundingClientRect();
    const a = Math.atan2(e.clientX - box.left - cx, cy - (e.clientY - box.top));
    return (Math.round((a / TURN) * n) + n) % n;
  };

  const tip = (i: number): TipRow[] => columns.map((c, j) => ({ color: c.color, name: c.name, value: format(rows[i].values[j], c.unit) }));
  const current = at == null ? null : rows[at];
  const summary = t('parts.summary', { label, items: rows.map((r) => `${r.long ?? r.label} ${columns.map((c, j) => format(r.values[j], c.unit)).join(' / ')}`).join(', ') });

  return (
    <Frame boxRef={ref} marks={marks} summary={summary} announce={current ? spoken(current.long ?? current.label, tip(at!)) : ''}>
      <div className="relative" style={{ height }}>
        {width > 0 && (
          <div dir="ltr" className={cn('relative h-full', onPick && 'cursor-pointer')}
            onPointerMove={(e) => marks.setActive(nearest(e))} onClick={onPick && ((e) => onPick(rows[nearest(e)].key))}>
            <svg width={width} height={height} aria-hidden className="viz-fade block">
              {[1, 2, 3, 4].map((ring) => (
                <polygon key={ring} points={rows.map((_, i) => point(i, (R * ring) / 4).join(',')).join(' ')} fill="none" className="stroke-border" />
              ))}
              {rows.map((r, i) => {
                const [x, y] = point(i, R);
                return <line key={r.key} x1={cx} y1={cy} x2={x} y2={y} className={at === i ? 'stroke-muted-foreground' : 'stroke-border'} />;
              })}
              {columns.map((c, j) => {
                const known = rows.every((r) => r.values[j] != null);
                // A missing value breaks the outline; it is never drawn at the centre.
                const d = known
                  ? `M${rows.map((r, i) => spot(i, r.values[j]!)).join('L')}Z`
                  : rows.map((r, i) => {
                    const next = rows[(i + 1) % n].values[j];
                    return r.values[j] == null || next == null ? '' : `M${spot(i, r.values[j]!)}L${spot((i + 1) % n, next)}`;
                  }).join('');
                return (
                  <g key={c.key}>
                    <path d={d} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" fillOpacity={0.12} style={{ stroke: c.color, fill: known ? c.color : 'none' }} />
                    {rows.map((r, i) => {
                      const v = r.values[j];
                      if (v == null) return null;
                      const [x, y] = spot(i, v).split(' ');
                      return <circle key={r.key} cx={x} cy={y} r={at === i ? 5 : 3} style={{ fill: c.color }} />;
                    })}
                  </g>
                );
              })}
              <text x={cx + 4} y={cy - R + 14} strokeWidth={4} paintOrder="stroke" className="fill-muted-foreground stroke-grouped-surface text-xs tabular-nums">{format(max, unit)}</text>
            </svg>
            {rows.map((r, i) => {
              const sin = Math.sin(angle(i)), up = Math.cos(angle(i)) > 0;
              const [x, y] = point(i, R + 8);
              const middle = Math.abs(sin) < 0.2;
              const left = middle ? Math.max(0, x - nameWidth / 2) : sin > 0 ? x : Math.max(0, x - nameWidth);
              const box = middle ? Math.min(nameWidth, width - left) : sin > 0 ? Math.min(nameWidth, width - x) : x - left;
              return (
                <span key={r.key} aria-hidden dir="auto" title={r.long ?? r.label}
                  className={cn('absolute truncate text-xs leading-4', at === i ? 'font-semibold text-foreground' : 'text-muted-foreground')}
                  style={{ left, width: box, top: middle ? (up ? y - 16 : y) : y - 8, textAlign: middle ? 'center' : sin > 0 ? 'left' : 'right' }}>{r.label}</span>
              );
            })}
          </div>
        )}
        {current && width > 0 && (
          <Tooltip x={point(at!, R)[0]} y={point(at!, R)[1]} width={width}
            title={current.long ?? current.label} rows={tip(at!)} foot={onPick ? t('parts.pick') : undefined} />
        )}
      </div>
      {legend && columns.length > 1 && <ColorKey items={columns.map((c) => [c.name, c.color])} />}
    </Frame>
  );
}

/* ---- Gauge ---- */

export function VizGauge(props: VizProps) {
  const { data, target } = props;
  // Nothing now, nothing before and no goal: there is no level to show.
  const flat = data.totals[0] === 0 && !data.previousTotals?.[0] && !(target != null && target > 0);
  return data.columns.length && !flat ? <Gauge {...props} /> : <Empty />;
}

function Gauge({ label, data, format, height = 180, target }: VizProps) {
  const t = useTranslations('Analytics.viz');
  const percent = usePercent();
  const [ref, width] = useWidth<HTMLDivElement>();
  const column = data.columns[0];
  const value = data.totals[0] ?? null;
  const previous = data.previousTotals?.[0] ?? null;
  const goal = target != null && target > 0 ? target : null;
  const marks = useMarks(1);
  const end = gaugeEnd(value, previous, goal, column.unit);
  const filled = Math.min(1, Math.max(0, (value ?? 0) / end));
  const text = format(value, column.unit);
  const of = goal != null && value != null ? t('parts.ofTarget', { percent: percent(value, goal) }) : '';
  const color = column.color || VIZ_COLORS[0];
  const R = Math.max(40, Math.min(width / 2 - 12, height - 36));
  const cx = width / 2, cy = R + 10;
  const arc = `M${cx - R} ${cy}A${R} ${R} 0 0 1 ${cx + R} ${cy}`;
  const tip: TipRow[] = [
    { color, name: column.name, value: text },
    ...(goal != null ? [{ color: 'var(--muted-foreground)', name: t('parts.target'), value: format(goal, column.unit) }] : []),
  ];
  const summary = t('parts.summary', { label, items: [`${column.name} ${text}`, goal != null ? `${t('parts.target')} ${format(goal, column.unit)}` : '', of].filter(Boolean).join(', ') });

  return (
    <Frame boxRef={ref} marks={marks} summary={summary} announce={marks.at == null ? '' : `${spoken(label, tip)}${of ? `, ${of}` : ''}`}>
      {width > 0 && (
        <div dir="ltr" onPointerEnter={() => marks.setActive(0)}>
          <svg width={width} height={cy + 24} aria-hidden className="viz-fade block">
            <path d={arc} fill="none" strokeWidth={14} className="stroke-muted" />
            {filled > 0 && <path d={arc} fill="none" strokeWidth={14} pathLength={100} strokeDasharray={`${filled * 100} 100`} style={{ stroke: color }} />}
            <text x={cx} y={cy - 4} textAnchor="middle" className="fill-foreground font-semibold tabular-nums"
              style={{ fontSize: Math.max(12, Math.min(32, (2 * R - 30) / (text.length * 0.6))) }}>{text}</text>
            <text x={cx - R - 7} y={cy + 18} className="fill-muted-foreground text-xs tabular-nums">{format(0, column.unit)}</text>
            <text x={cx + R + 7} y={cy + 18} textAnchor="end" className="fill-muted-foreground text-xs tabular-nums">{format(end, column.unit)}</text>
          </svg>
        </div>
      )}
      {of && <p className="truncate text-center text-[13px] text-muted-foreground tabular-nums">{of}</p>}
      {marks.at != null && width > 0 && <Tooltip x={cx} y={cy - R} width={width} title={label} rows={tip} pinned />}
    </Frame>
  );
}
