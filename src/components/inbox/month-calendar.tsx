'use client';

// A month calendar shown inside the form it belongs to (not a popup): the month
// with previous / next arrows, the weekday initials (starting on the locale's
// first day of the week) and the days. Today is marked, the chosen day is
// filled, and days before `min` cannot be picked. The arrow keys move the
// chosen day (a day or a week at a time), PageUp / PageDown a month.

import { useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useFormatter, useLocale } from 'next-intl';
import { cn } from '@/lib/utils';

const pad = (n: number) => String(n).padStart(2, '0');
/** YYYY-MM-DD for a local date. */
export const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDay = (iso: string): Date | null => {
  const [y, m, d] = iso.split('-').map(Number);
  return y && m && d ? new Date(y, m - 1, d) : null;
};

/** 0 = Sunday … 6 = Saturday: the locale's first day of the week (Intl weekInfo; Sunday when unknown). */
function firstWeekday(locale: string): number {
  try {
    const info = (new Intl.Locale(locale) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } });
    const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    return firstDay ? firstDay % 7 : 0;
  } catch {
    return 0;
  }
}

export function MonthCalendar({ value, onChange, min, className }: {
  /** The chosen day, YYYY-MM-DD. */
  value: string;
  onChange: (day: string) => void;
  /** The first day that can be picked, YYYY-MM-DD. */
  min?: string;
  className?: string;
}) {
  const format = useFormatter();
  const locale = useLocale();
  const grid = useRef<HTMLDivElement>(null);
  const chosen = parseDay(value) ?? new Date();
  const [view, setView] = useState({ y: chosen.getFullYear(), m: chosen.getMonth() });
  // When the day changes from outside (a quick pick), show its month.
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    if (chosen.getFullYear() !== view.y || chosen.getMonth() !== view.m) setView({ y: chosen.getFullYear(), m: chosen.getMonth() });
  }

  const today = isoDay(new Date());
  const start = firstWeekday(locale);
  const first = new Date(view.y, view.m, 1);
  const offset = (first.getDay() - start + 7) % 7;
  const daysInMonth = new Date(view.y, view.m + 1, 0).getDate();
  const cells = Array.from({ length: Math.ceil((offset + daysInMonth) / 7) * 7 }, (_, i) => new Date(view.y, view.m, 1 - offset + i));
  const weekdays = Array.from({ length: 7 }, (_, i) => format.dateTime(new Date(2023, 0, 1 + ((start + i) % 7)), { weekday: 'narrow' }));
  const tooEarly = (iso: string) => Boolean(min && iso < min);
  const lastOfPrev = isoDay(new Date(view.y, view.m, 0));

  const shiftMonth = (by: number) => setView(({ y, m }) => ({ y: new Date(y, m + by, 1).getFullYear(), m: new Date(y, m + by, 1).getMonth() }));
  const pick = (iso: string, focus = false) => {
    if (tooEarly(iso)) return;
    onChange(iso);
    if (focus) requestAnimationFrame(() => grid.current?.querySelector<HTMLButtonElement>(`[data-day="${iso}"]`)?.focus());
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    const months = e.key === 'PageUp' ? -1 : e.key === 'PageDown' ? 1 : 0;
    if (!by && !months) return;
    e.preventDefault();
    const next = months ? new Date(chosen.getFullYear(), chosen.getMonth() + months, chosen.getDate()) : new Date(chosen.getFullYear(), chosen.getMonth(), chosen.getDate() + by!);
    pick(isoDay(next), true);
  };

  const arrow = 'text-muted-foreground hover:text-foreground hover:bg-muted grid size-6 place-items-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-30';

  return (
    <div className={cn('bg-muted/60 rounded-2xl px-2.5 pt-0.5 pb-1', className)}>
      <div className="flex items-center justify-between pl-1.5">
        <p aria-live="polite" className="text-[13px] font-semibold">{format.dateTime(first, { month: 'long', year: 'numeric' })}</p>
        <div className="flex items-center gap-0.5">
          <button type="button" aria-label={format.dateTime(new Date(view.y, view.m - 1, 1), { month: 'long', year: 'numeric' })}
            disabled={tooEarly(lastOfPrev)} onClick={() => shiftMonth(-1)} className={arrow}>
            <ChevronLeft className="size-4" aria-hidden />
          </button>
          <button type="button" aria-label={format.dateTime(new Date(view.y, view.m + 1, 1), { month: 'long', year: 'numeric' })}
            onClick={() => shiftMonth(1)} className={arrow}>
            <ChevronRight className="size-4" aria-hidden />
          </button>
        </div>
      </div>
      <div aria-hidden className="text-muted-foreground grid grid-cols-7 text-center text-[11px] font-medium">
        {weekdays.map((w, i) => <span key={i} className="leading-5">{w}</span>)}
      </div>
      <div ref={grid} role="group" aria-label={format.dateTime(first, { month: 'long', year: 'numeric' })} onKeyDown={onKeyDown} className="grid grid-cols-7">
        {cells.map((day) => {
          const iso = isoDay(day);
          const inMonth = day.getMonth() === view.m;
          const on = iso === value;
          const disabled = tooEarly(iso);
          return (
            <div key={iso} className="grid place-items-center">
              <button
                type="button"
                data-day={iso}
                tabIndex={on ? 0 : -1}
                aria-pressed={on}
                aria-current={iso === today ? 'date' : undefined}
                aria-label={format.dateTime(day, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                disabled={disabled}
                onClick={() => pick(iso)}
                className={cn(
                  'grid size-[26px] place-items-center rounded-full text-[13px] pointer-coarse:size-9 tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-30',
                  on ? 'bg-primary text-primary-foreground font-semibold'
                    : iso === today ? 'text-primary hover:bg-primary/10 font-semibold'
                    : inMonth ? 'hover:bg-card' : 'text-muted-foreground/50 hover:bg-card'
                )}
              >
                {day.getDate()}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
