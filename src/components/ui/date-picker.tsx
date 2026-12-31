"use client"

/**
 * A date field in Apple's style: a soft grey pill that shows the date in words ("20 Dec 2026") and opens a small
 * month calendar, like the compact date picker in macOS and iOS. The value is a plain "YYYY-MM-DD" string, the same
 * as <input type="date">, so it can replace one without changing what a page stores or sends. With `time` the value is
 * "YYYY-MM-DDTHH:mm", as <input type="datetime-local">: a time under the calendar opens the wheel, like iOS.
 */
import { useMemo, useRef, useState, type KeyboardEvent } from "react"
import { flushSync } from "react-dom"
import { useLocale, useTranslations } from "next-intl"
import { TimeWheel } from "@/components/ui/time-wheel"
import { CalendarDays, ChevronLeft, ChevronRight, Clock } from "lucide-react"

import { cn } from "@/lib/utils"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

type Props = {
  value: string
  onChange: (value: string) => void
  /** The field's name for screen readers, e.g. "From". */
  label: string
  /** Shown when no date is picked. */
  placeholder?: string
  invalid?: boolean
  className?: string
  id?: string
  /** Pick a time too. */
  time?: boolean
  /** The first day that can be picked (a date, or a date and time). */
  min?: string
  /** The last day that can be picked. */
  max?: string
  /** Which day "Today" is, where that is not the device's own (the workspace's time zone). */
  today?: string
  disabled?: boolean
  /** "pill": the grey capsule of a toolbar; "field": a full-width box like the other fields of a form. */
  variant?: "pill" | "field"
  "aria-describedby"?: string
}

/** The look of the box that opens a picker, shared with the time picker. */
export const pickerTrigger = (variant: "pill" | "field") => cn(
  "inline-flex items-center gap-2 text-sm whitespace-nowrap transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:ring-2 aria-invalid:ring-destructive/40 pointer-coarse:h-11",
  variant === "pill"
    ? "h-9 min-w-36 rounded-[10px] bg-foreground/[0.07] px-3 hover:bg-foreground/[0.1] data-[popup-open]:bg-foreground/[0.1]"
    : "h-9 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 hover:bg-foreground/[0.04] data-[popup-open]:border-ring dark:bg-input/30",
)

const pad = (n: number) => String(n).padStart(2, "0")
const toIso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
function fromIso(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Number.isNaN(d.getTime()) ? null : d
}
const sameDay = (a: Date | null, b: Date | null) =>
  !!a && !!b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

/** Monday first, as the rest of the app counts weeks (Analytics: "weeks start on Monday"). */
function monthGrid(year: number, month: number): Date[] {
  const first = new Date(year, month, 1)
  const lead = (first.getDay() + 6) % 7
  return Array.from({ length: 42 }, (_, i) => new Date(year, month, 1 - lead + i))
}

export function DatePicker({ value, onChange, label, placeholder, invalid, className, id, time = false, min, max, today: todayIs, disabled, variant = "pill", "aria-describedby": describedBy }: Props) {
  const t = useTranslations("DatePicker")
  const locale = useLocale()
  const selected = fromIso(value.slice(0, 10))
  const clock = /T(\d{2}:\d{2})/.exec(value)?.[1] ?? /T(\d{2}:\d{2})/.exec(min ?? "")?.[1] ?? "09:00"
  const minDay = min?.slice(0, 10) ?? ""
  const maxDay = max?.slice(0, 10) ?? ""
  const outside = (iso: string) => (!!minDay && iso < minDay) || (!!maxDay && iso > maxDay)
  const [wheel, setWheel] = useState(false)
  const today = fromIso(todayIs ?? "") ?? new Date()
  const [open, setOpen] = useState(false)
  const [view, setView] = useState(() => {
    const base = selected ?? today
    return { year: base.getFullYear(), month: base.getMonth() }
  })
  const [focusDay, setFocusDay] = useState<Date>(selected ?? today)
  const gridRef = useRef<HTMLDivElement>(null)

  const fmt = useMemo(() => ({
    field: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }),
    month: new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }),
    weekday: new Intl.DateTimeFormat(locale, { weekday: "narrow" }),
    full: new Intl.DateTimeFormat(locale, { dateStyle: "full" }),
    clock: new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }),
  }), [locale])
  const days = monthGrid(view.year, view.month)
  const clockText = fmt.clock.format(new Date(2026, 0, 1, Number(clock.slice(0, 2)), Number(clock.slice(3))))
  const weekdays = days.slice(0, 7).map((d) => fmt.weekday.format(d))

  const openAt = (next: boolean) => {
    if (next) {
      const base = selected ?? today
      setView({ year: base.getFullYear(), month: base.getMonth() })
      setFocusDay(base)
      setWheel(false)
    }
    setOpen(next)
  }
  const shiftMonth = (by: number) => setView((v) => {
    const d = new Date(v.year, v.month + by, 1)
    return { year: d.getFullYear(), month: d.getMonth() }
  })
  const pick = (d: Date) => {
    if (outside(toIso(d))) return
    if (time) { onChange(`${toIso(d)}T${clock}`); setFocusDay(d); setView({ year: d.getFullYear(), month: d.getMonth() }) }
    else { onChange(toIso(d)); setOpen(false) }
  }

  // Arrow keys move a day or a week, Page Up/Down a month, Home/End to the week's ends (the grid pattern).
  const onGridKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
    let next: Date | null = null
    if (e.key in step) next = new Date(focusDay.getFullYear(), focusDay.getMonth(), focusDay.getDate() + step[e.key])
    else if (e.key === "PageUp" || e.key === "PageDown") next = new Date(focusDay.getFullYear(), focusDay.getMonth() + (e.key === "PageUp" ? -1 : 1), focusDay.getDate())
    else if (e.key === "Home") next = new Date(focusDay.getFullYear(), focusDay.getMonth(), focusDay.getDate() - ((focusDay.getDay() + 6) % 7))
    else if (e.key === "End") next = new Date(focusDay.getFullYear(), focusDay.getMonth(), focusDay.getDate() + (6 - ((focusDay.getDay() + 6) % 7)))
    if (!next) return
    e.preventDefault()
    setFocusDay(next)
    setView({ year: next.getFullYear(), month: next.getMonth() })
    requestAnimationFrame(() => gridRef.current?.querySelector<HTMLButtonElement>(`[data-iso="${toIso(next)}"]`)?.focus())
  }

  return (
    <Popover open={open} onOpenChange={openAt}>
      <PopoverTrigger
        id={id}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-label={selected ? `${label}: ${fmt.full.format(selected)}${time ? `, ${clockText}` : ""}` : `${label}: ${placeholder ?? t("choose")}`}
        aria-invalid={invalid || undefined}
        className={cn(
          pickerTrigger(variant),
          selected ? "text-foreground" : "text-muted-foreground",
          className,
        )}
      >
        <CalendarDays aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate">{selected ? `${fmt.field.format(selected)}${time ? `, ${clockText}` : ""}` : placeholder ?? t("choose")}</span>
      </PopoverTrigger>
      {/* On a short screen the calendar scrolls, so the time and Done stay in reach. */}
      <PopoverContent align="start" className="max-h-(--available-height) w-[17.5rem] gap-1 overflow-y-auto rounded-[14px] p-3"
        // Focus starts on the picked day (or today), so the arrow keys work at once.
        initialFocus={() => gridRef.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]') ?? true}>
        <div className="flex items-center justify-between ps-1.5">
          <p className="text-sm font-semibold text-foreground" aria-live="polite">
            {fmt.month.format(new Date(view.year, view.month, 1))}
          </p>
          <div className={cn("flex items-center", wheel && "invisible")}>
            <button type="button" onClick={() => shiftMonth(-1)} aria-label={t("previousMonth")}
              className="inline-flex size-8 items-center justify-center rounded-full text-primary transition-colors hover:bg-foreground/[0.06] focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:size-11">
              <ChevronLeft aria-hidden className="size-4 rtl:rotate-180" />
            </button>
            <button type="button" onClick={() => shiftMonth(1)} aria-label={t("nextMonth")}
              className="inline-flex size-8 items-center justify-center rounded-full text-primary transition-colors hover:bg-foreground/[0.06] focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:size-11">
              <ChevronRight aria-hidden className="size-4 rtl:rotate-180" />
            </button>
          </div>
        </div>
        <div role="grid" hidden={wheel} aria-label={fmt.month.format(new Date(view.year, view.month, 1))} ref={gridRef} onKeyDown={onGridKey}>
          <div role="row" className="grid grid-cols-7">
            {weekdays.map((w, i) => (
              <span key={i} role="columnheader" className="py-1 text-center text-xs font-semibold text-muted-foreground">{w}</span>
            ))}
          </div>
          {Array.from({ length: 6 }, (_, row) => (
            <div key={row} role="row" className="grid grid-cols-7">
              {days.slice(row * 7, row * 7 + 7).map((d) => {
                const inMonth = d.getMonth() === view.month
                const isSelected = sameDay(d, selected)
                const isToday = sameDay(d, today)
                const isFocus = sameDay(d, focusDay)
                return (
                  <span key={toIso(d)} role="gridcell" aria-selected={isSelected} className="flex justify-center py-px">
                    <button
                      type="button"
                      data-iso={toIso(d)}
                      tabIndex={isFocus ? 0 : -1}
                      aria-label={fmt.full.format(d)}
                      aria-current={isToday ? "date" : undefined}
                      disabled={outside(toIso(d))}
                      onClick={() => pick(d)}
                      className={cn(
                        "inline-flex size-9 items-center justify-center rounded-full text-sm tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:pointer-events-none disabled:opacity-35",
                        isSelected
                          ? "bg-primary font-semibold text-primary-foreground"
                          : isToday
                            ? "font-semibold text-primary hover:bg-primary/10"
                            : inMonth
                              ? "text-foreground hover:bg-foreground/[0.06]"
                              : "text-muted-foreground/60 hover:bg-foreground/[0.04]",
                      )}
                    >
                      {d.getDate()}
                    </button>
                  </span>
                )
              })}
            </div>
          ))}
        </div>
        {time && (
          <div className="mt-1 border-t border-separator pt-2">
            <div className="flex items-center justify-between ps-1.5">
              <span className="text-sm font-medium">{t("time")}</span>
              <button type="button" aria-expanded={wheel} aria-label={`${t("time")}: ${clockText}`} onClick={() => setWheel((on) => !on)}
                className={cn("h-8 rounded-full bg-foreground/[0.07] px-3 text-sm font-medium tabular-nums transition-colors outline-none hover:bg-foreground/[0.1] focus-visible:ring-2 focus-visible:ring-primary/60 pointer-coarse:h-11", wheel && "text-primary")}>
                {clockText}
              </button>
            </div>
            {wheel && (
              <div className="pt-1 motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95">
                <TimeWheel value={clock} onChange={(next) => onChange(`${toIso(selected ?? (minDay ? fromIso(minDay) : null) ?? today)}T${next}`)} />
              </div>
            )}
          </div>
        )}
        <div className="mt-1 flex items-center justify-between border-t border-separator pt-2">
          <button type="button" onClick={() => pick(today)}
            className="rounded-md px-1.5 py-1 text-sm font-medium text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-primary">
            {t("today")}
          </button>
          {value && (
            <button type="button" onClick={() => {
              // The wheel applies its last number as it closes, so it closes first and the empty value stays.
              flushSync(() => setWheel(false))
              onChange("")
              setOpen(false)
            }}
              className="rounded-md px-1.5 py-1 text-sm text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
              {t("clear")}
            </button>
          )}
          {time && (
            <button type="button" onClick={() => setOpen(false)}
              className="rounded-md px-1.5 py-1 text-sm font-semibold text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-primary">
              {t("done")}
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * A time field in the same style: the time in the person's own format ("9:30 AM" or "09:30"), opening the iOS wheel.
 * The value is "HH:mm", as <input type="time">.
 */
export function TimePicker({ value, onChange, label, placeholder, invalid, className, id, disabled, variant = "pill" }: Omit<Props, "time" | "min" | "max" | "today">) {
  const t = useTranslations("DatePicker")
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const set = /^\d{2}:\d{2}/.test(value)
  const text = set ? new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(new Date(2026, 0, 1, Number(value.slice(0, 2)), Number(value.slice(3, 5)))) : placeholder ?? t("choose")
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger id={id} disabled={disabled} aria-label={`${label}: ${text}`} aria-invalid={invalid || undefined}
        className={cn(pickerTrigger(variant), variant === "pill" && "min-w-28", set ? "text-foreground" : "text-muted-foreground", className)}>
        <Clock aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate tabular-nums">{text}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 gap-1 rounded-[14px] p-3">
        <p className="ps-1.5 text-sm font-semibold text-foreground">{label}</p>
        <TimeWheel value={set ? value.slice(0, 5) : "09:00"} onChange={onChange} />
        <div className="mt-1 flex justify-end border-t border-separator pt-2">
          <button type="button" onClick={() => { if (!set) onChange("09:00"); setOpen(false) }}
            className="rounded-md px-1.5 py-1 text-sm font-semibold text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-primary">
            {t("done")}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
