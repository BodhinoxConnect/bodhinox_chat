'use client';

import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useTranslations } from 'next-intl';

import { useWidth } from '@/components/analytics/insights/charts';
import { cn } from '@/lib/utils';
import { MIN_CELL } from './rules';

const LEVELS = [0, 14, 32, 54, 76, 98];
const shade = (level: number) => `color-mix(in srgb, var(--primary) ${LEVELS[level]}%, var(--muted))`;
const DAYS = [0, 1, 2, 3, 4, 5, 6];

/** Shade 1 to 5 by rank among the different values, so one extreme hour does not leave the rest blank. */
export function levels(values: (number | null)[][]): (value: number | null) => number {
  const ranked = [...new Set(values.flat().filter((v): v is number => !!v))].sort((a, b) => a - b);
  return (value) => (!value ? 0 : ranked.length < 3 ? 3 + ranked.indexOf(value) : Math.ceil(((ranked.indexOf(value) + 1) / ranked.length) * 5));
}

/**
 * Seven days by 24 hours, Monday first. One tab stop: the arrow keys move in both directions, Home and End along
 * the row. On a phone it turns into eight bands of three hours by seven days. With `counts` (how many readings stand
 * behind each value) an hour with too few is left blank and a band shows its slowest hour; without, a band is a sum.
 */
export function WeekHourGrid({ label, values, counts, format, dayLabel, hourLabel, describe }: {
  label: string;
  values: (number | null)[][];
  counts?: number[][];
  format: (value: number) => string;
  dayLabel: (day: number, long?: boolean) => string;
  hourLabel: (hour: number) => string;
  /** The words of one cell, when "Monday, 9 AM: 11" is not enough. */
  describe?: (day: string, hour: string, value: number) => string;
}) {
  const t = useTranslations('Analytics.kit.grid');
  const [ref, width] = useWidth<HTMLDivElement>();
  const gridRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<{ day: number; at: number } | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);
  const turned = width > 0 && width < 480;
  const per = turned ? 3 : 1;

  // cells[day][band]: one hour, or three on a phone.
  const { cells, few } = useMemo(() => {
    const known = values.map((row, d) => row.map((v, h) => (counts && counts[d][h] < MIN_CELL ? null : v)));
    const bands = Array.from({ length: 24 / per }, (_, b) => Array.from({ length: per }, (__, k) => b * per + k));
    return {
      cells: known.map((row) => bands.map((hours) => {
        const read = hours.map((h) => row[h]).filter((v): v is number => v != null);
        return read.length ? (counts ? Math.max(...read) : read.reduce((a, b) => a + b, 0)) : null;
      })),
      few: values.map((_, d) => bands.map((hours) => !!counts && hours.some((h) => counts[d][h] > 0))),
    };
  }, [values, counts, per]);
  const level = useMemo(() => levels(cells), [cells]);
  let peak = { day: 0, at: 0, value: 0 };
  cells.forEach((row, day) => row.forEach((v, at) => { if ((v ?? 0) > peak.value) peak = { day, at, value: v! }; }));

  const bands = cells[0]?.length ?? 24;
  const stop = active ?? peak;
  const hourName = (at: number) => (turned ? t('band', { from: hourLabel(at * 3), to: hourLabel(at * 3 + 3) }) : hourLabel(at));
  const words = (day: number, at: number) => {
    const v = cells[day][at];
    if (v != null && describe) return describe(dayLabel(day, true), hourName(at), v);
    return t('cell', { day: dayLabel(day, true), hour: hourName(at), value: v == null ? (few[day][at] ? t('tooFew') : '–') : format(v) });
  };
  const show = (day: number, at: number, el: HTMLElement) => {
    const box = ref.current?.getBoundingClientRect(), cell = el.getBoundingClientRect();
    setActive({ day, at });
    if (box) setTip({ x: cell.left - box.left + cell.width / 2, y: cell.top - box.top });
  };
  const hide = () => { setActive(null); setTip(null); };
  const onKey = (event: KeyboardEvent) => {
    const rtl = gridRef.current && getComputedStyle(gridRef.current).direction === 'rtl' ? -1 : 1;
    // Along the row and across rows swap when the grid is turned.
    const along = ({ ArrowRight: rtl, ArrowLeft: -rtl } as Record<string, number>)[event.key] ?? 0;
    const across = ({ ArrowDown: 1, ArrowUp: -1 } as Record<string, number>)[event.key] ?? 0;
    if (event.key === 'Escape') { hide(); return; }
    const edge = event.key === 'Home' ? 0 : event.key === 'End' ? Infinity : null;
    if (!along && !across && edge == null) return;
    event.preventDefault();
    const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
    let { day, at } = stop;
    if (turned) { day = edge ?? day + along; at += across; } else { at = edge ?? at + along; day += across; }
    gridRef.current?.querySelector<HTMLElement>(`[data-cell="${clamp(day, 6)}-${clamp(at, bands - 1)}"]`)?.focus();
  };

  const cell = (day: number, at: number, i: number) => {
    const v = cells[day][at];
    return (
      <div key={`${day}-${at}`} role="gridcell" data-cell={`${day}-${at}`} aria-label={words(day, at)}
        tabIndex={stop.day === day && stop.at === at ? 0 : -1}
        onPointerEnter={(e) => show(day, at, e.currentTarget)} onFocus={(e) => show(day, at, e.currentTarget)} onBlur={hide}
        className={cn('viz-fade rounded-[5px] outline-none transition-transform duration-150 hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring/50',
          turned ? 'h-9' : 'h-7', v == null && 'border border-border', peak.value > 0 && peak.day === day && peak.at === at && 'ring-2 ring-foreground/70 ring-offset-1 ring-offset-grouped-surface')}
        style={{ background: v == null ? undefined : shade(level(v)), '--i': i } as CSSProperties} />
    );
  };
  const rowClass = 'grid items-center gap-[3px]';
  const heads = 'truncate text-xs text-muted-foreground';
  return (
    <div ref={ref} className="relative" onPointerLeave={hide}>
      <div ref={gridRef} role="grid" aria-label={t('label', { label })} onKeyDown={onKey} className="grid gap-[3px]">
        {turned ? (
          <>
            <div role="row" className={rowClass} style={{ gridTemplateColumns: '2.75rem repeat(7, minmax(0, 1fr))' }}>
              <span role="columnheader" aria-hidden />
              {DAYS.map((d) => <span key={d} role="columnheader" className="text-center text-xs whitespace-nowrap text-muted-foreground">{dayLabel(d)}</span>)}
            </div>
            {Array.from({ length: bands }, (_, at) => (
              <div key={at} role="row" className={rowClass} style={{ gridTemplateColumns: '2.75rem repeat(7, minmax(0, 1fr))' }}>
                <span role="rowheader" aria-label={hourName(at)} className={heads}>{hourLabel(at * 3)}</span>
                {DAYS.map((d) => cell(d, at, d))}
              </div>
            ))}
          </>
        ) : (
          <>
            {DAYS.map((d) => (
              <div key={d} role="row" className={rowClass} style={{ gridTemplateColumns: '2.75rem repeat(24, minmax(0, 1fr))' }}>
                <span role="rowheader" className={heads}>{dayLabel(d)}</span>
                {cells[d].map((_, h) => cell(d, h, h))}
              </div>
            ))}
            <div aria-hidden className={rowClass} style={{ gridTemplateColumns: '2.75rem repeat(8, minmax(0, 1fr))' }}>
              <span />
              {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => <span key={h} className={heads}>{hourLabel(h)}</span>)}
            </div>
          </>
        )}
      </div>
      <p aria-hidden className="mt-3 flex items-center justify-end gap-1 text-xs text-muted-foreground">
        {t('less')}
        {[1, 2, 3, 4, 5].map((l) => <i key={l} className="size-3 rounded-[3px]" style={{ background: shade(l) }} />)}
        {t('more')}
      </p>
      {active && tip && (
        <p aria-hidden className="pointer-events-none absolute z-10 w-max max-w-full -translate-y-full rounded-lg border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-lg"
          style={{ left: Math.max(0, Math.min(tip.x - 90, width - 200)), top: tip.y - 8 }}>
          {words(active.day, active.at)}
        </p>
      )}
      <p className="sr-only" aria-live="polite">{active ? words(active.day, active.at) : ''}</p>
    </div>
  );
}
