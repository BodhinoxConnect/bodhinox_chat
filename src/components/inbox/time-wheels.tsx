'use client';

// A time picker of wheels, like a phone's alarm clock: an hour column, a minute
// column and (on 12-hour locales) an AM/PM column. The chosen value sits large
// in the middle with its neighbours faded above and below. Scroll or drag a
// column, tap a neighbour, use the arrow keys, or type the hour and minute.

import { useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

type Part = 'hour' | 'minute';

const pad = (n: number) => String(n).padStart(2, '0');
/** How far a drag moves before the wheel turns one step. */
const DRAG_STEP_PX = 28;

/** The locale's AM and PM words (formatToParts dayPeriod), with a fallback. */
function dayPeriods(locale: string): [string, string] {
  const word = (h: number) =>
    new Intl.DateTimeFormat(locale, { hour: 'numeric', hour12: true })
      .formatToParts(new Date(2000, 0, 1, h))
      .find((p) => p.type === 'dayPeriod')?.value;
  return [word(9) ?? 'AM', word(21) ?? 'PM'];
}

/** Whether the locale writes times on a 12-hour clock. */
export function usesTwelveHours(locale: string): boolean {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hour12 !== false;
}

/** Turns a column with the mouse wheel or a vertical drag, one step at a time. */
function useWheelGestures(step: (by: number) => void) {
  const drag = useRef<{ y: number; moved: boolean } | null>(null);
  const wheelRest = useRef(0);
  return {
    onWheel: (e: ReactWheelEvent) => {
      wheelRest.current += e.deltaY;
      if (Math.abs(wheelRest.current) < 40) return;
      step(wheelRest.current > 0 ? 1 : -1);
      wheelRest.current = 0;
    },
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      drag.current = { y: e.clientY, moved: false };
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const dy = e.clientY - d.y;
      if (Math.abs(dy) < DRAG_STEP_PX) return;
      if (!d.moved) e.currentTarget.setPointerCapture(e.pointerId);
      d.moved = true;
      d.y = e.clientY;
      step(dy < 0 ? 1 : -1); // dragging up brings the later values in
    },
    onPointerUp: () => { drag.current = null; },
    onPointerCancel: () => { drag.current = null; },
  };
}

export function TimeWheels({ value, onChange, className }: {
  /** HH:mm (24-hour). */
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  const t = useTranslations('Inbox.reminders.clock');
  const locale = useLocale();
  const twelve = usesTwelveHours(locale);
  const minuteField = useRef<HTMLInputElement>(null);
  // What is being typed into the hour or the minute, until the field loses focus.
  const [draft, setDraft] = useState<{ part: Part; text: string } | null>(null);

  const [hh, mm] = value.split(':').map(Number);
  const hour = Number.isFinite(hh) ? hh : 9;
  const minute = Number.isFinite(mm) ? mm : 0;
  const pm = hour >= 12;
  const [amWord, pmWord] = dayPeriods(locale);
  const set = (h: number, m: number) => onChange(`${pad(((h % 24) + 24) % 24)}:${pad(((m % 60) + 60) % 60)}`);

  // Step the hour (staying in AM or PM on a 12-hour clock) or the minute, wrapping around.
  const hourAfter = (by: number) => (twelve ? (pm ? 12 : 0) + ((((hour % 12) + by) % 12) + 12) % 12 : (((hour + by) % 24) + 24) % 24);
  const minuteAfter = (by: number) => (((minute + by) % 60) + 60) % 60;
  const stepPart = (part: Part, by: number) => (part === 'hour' ? set(hourAfter(by), minute) : set(hour, minuteAfter(by)));
  const hourText = (h: number) => (twelve ? String(h % 12 === 0 ? 12 : h % 12) : pad(h));

  // Typing: digits only; a valid number applies at once, and a finished hour moves on to the minute.
  const valid = (part: Part, n: number) => (part === 'minute' ? n <= 59 : twelve ? n >= 1 && n <= 12 : n <= 23);
  const typeInto = (part: Part, raw: string) => {
    const text = raw.replace(/\D/g, '').slice(0, 2);
    setDraft({ part, text });
    const n = Number(text);
    if (!text || !valid(part, n)) return;
    if (part === 'minute') return set(hour, n);
    set(twelve ? (n % 12) + (pm ? 12 : 0) : n, minute);
    if (text.length === 2 || n > (twelve ? 1 : 2)) minuteField.current?.focus();
  };

  const hourWheel = useWheelGestures((by) => stepPart('hour', by));
  const minuteWheel = useWheelGestures((by) => stepPart('minute', by));
  const periodWheel = useWheelGestures((by) => { if ((by > 0) !== pm) set(hour + (pm ? -12 : 12), minute); });

  const faded = 'text-muted-foreground/60 hover:text-foreground h-7 w-full rounded-lg text-[17px] tabular-nums transition-colors outline-none';
  const column = (part: Part) => {
    const gestures = part === 'hour' ? hourWheel : minuteWheel;
    const before = part === 'hour' ? hourText(hourAfter(-1)) : pad(minuteAfter(-1));
    const after = part === 'hour' ? hourText(hourAfter(1)) : pad(minuteAfter(1));
    return (
      <div {...gestures} className="flex w-14 touch-none sm:w-16 flex-col items-center select-none">
        <button type="button" tabIndex={-1} aria-label={`${t(part)} ${before}`} onClick={() => stepPart(part, -1)} className={faded}>
          {before}
        </button>
        <input
          ref={part === 'minute' ? minuteField : undefined}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          maxLength={2}
          aria-label={t(part)}
          value={draft?.part === part ? draft.text : part === 'hour' ? hourText(hour) : pad(minute)}
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.currentTarget.select()}
          onChange={(e) => typeInto(part, e.target.value)}
          onBlur={() => setDraft(null)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); setDraft(null); stepPart(part, e.key === 'ArrowUp' ? -1 : 1); }
            else if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
          }}
          className="text-foreground focus:text-primary selection:bg-primary/15 h-11 w-full bg-transparent text-center text-[30px] leading-none font-semibold tabular-nums caret-primary outline-none"
        />
        <button type="button" tabIndex={-1} aria-label={`${t(part)} ${after}`} onClick={() => stepPart(part, 1)} className={faded}>
          {after}
        </button>
      </div>
    );
  };

  const otherPeriod = (
    <button type="button" onClick={() => set(hour + (pm ? -12 : 12), minute)} className={cn(faded, 'text-[15px]')}>
      {pm ? amWord : pmWord}
    </button>
  );

  return (
    <div data-time-wheels className={cn('group/wheels bg-muted/60 relative flex min-w-0 items-center justify-center overflow-hidden rounded-2xl px-2 py-1 sm:px-3', className)}>
      {/* The band behind the chosen row; it takes a soft accent while the hour or minute is being typed. */}
      <span aria-hidden className="bg-card ring-border/60 group-focus-within/wheels:ring-primary/35 pointer-events-none absolute inset-x-2 top-1/2 h-11 -translate-y-1/2 rounded-xl ring-1 transition-shadow sm:inset-x-3" />
      <div className="relative flex items-center gap-1">
        {column('hour')}
        <span aria-hidden className="text-foreground pb-1 text-[28px] font-semibold">:</span>
        {column('minute')}
        {twelve && (
          // AM above PM, like a wheel: the chosen one sits on the band, the other faded beside it.
          <div {...periodWheel} role="group" aria-label={`${amWord} / ${pmWord}`} className="ml-1 flex w-12 touch-none sm:ml-2 sm:w-14 flex-col items-center select-none">
            {pm ? otherPeriod : <span aria-hidden className="h-7" />}
            <span aria-current="true" className="grid h-11 place-items-center text-[17px] font-semibold">{pm ? pmWord : amWord}</span>
            {pm ? <span aria-hidden className="h-7" /> : otherPeriod}
          </div>
        )}
      </div>
    </div>
  );
}
