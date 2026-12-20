"use client"

/**
 * A date field in Apple's style: a soft grey pill that shows the date in words ("20 Dec 2026") and opens a small
 * month calendar, like the compact date picker in macOS and iOS. The value is a plain "YYYY-MM-DD" string, the same
 * as <input type="date">, so it can replace one without changing what a page stores or sends.
 */
import { useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useLocale, useTranslations } from "next-intl"
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react"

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
}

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

export function DatePicker({ value, onChange, label, placeholder, invalid, className }: Props) {
  const t = useTranslations("DatePicker")
  const locale = useLocale()
  const selected = fromIso(value)
  const today = new Date()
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
  }), [locale])
  const days = monthGrid(view.year, view.month)
  const weekdays = days.slice(0, 7).map((d) => fmt.weekday.format(d))

  const openAt = (next: boolean) => {
    if (next) {
      const base = selected ?? today
      setView({ year: base.getFullYear(), month: base.getMonth() })
      setFocusDay(base)
    }
    setOpen(next)
  }
  const shiftMonth = (by: number) => setView((v) => {
    const d = new Date(v.year, v.month + by, 1)
    return { year: d.getFullYear(), month: d.getMonth() }
  })
  const pick = (d: Date) => { onChange(toIso(d)); setOpen(false) }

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
        aria-label={selected ? `${label}: ${fmt.full.format(selected)}` : `${label}: ${placeholder ?? t("choose")}`}
        aria-invalid={invalid || undefined}
        className={cn(
          "inline-flex h-9 min-w-36 items-center gap-2 rounded-[10px] bg-foreground/[0.07] px-3 text-sm whitespace-nowrap transition-colors outline-none hover:bg-foreground/[0.1] focus-visible:ring-3 focus-visible:ring-ring/50 data-[popup-open]:bg-foreground/[0.1] pointer-coarse:h-11 aria-invalid:ring-2 aria-invalid:ring-destructive/40",
          selected ? "text-foreground" : "text-muted-foreground",
          className,
        )}
      >
        <CalendarDays aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate">{selected ? fmt.field.format(selected) : placeholder ?? t("choose")}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[17.5rem] gap-1 rounded-[14px] p-3"
        // Focus starts on the picked day (or today), so the arrow keys work at once.
        initialFocus={() => gridRef.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]') ?? true}>
        <div className="flex items-center justify-between ps-1.5">
          <p className="text-sm font-semibold text-foreground" aria-live="polite">
            {fmt.month.format(new Date(view.year, view.month, 1))}
          </p>
          <div className="flex items-center">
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
        <div role="grid" aria-label={fmt.month.format(new Date(view.year, view.month, 1))} ref={gridRef} onKeyDown={onGridKey}>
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
                      onClick={() => pick(d)}
                      className={cn(
                        "inline-flex size-9 items-center justify-center rounded-full text-sm tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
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
        <div className="mt-1 flex items-center justify-between border-t border-separator pt-2">
          <button type="button" onClick={() => pick(new Date())}
            className="rounded-md px-1.5 py-1 text-sm font-medium text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-primary">
            {t("today")}
          </button>
          {value && (
            <button type="button" onClick={() => { onChange(""); setOpen(false) }}
              className="rounded-md px-1.5 py-1 text-sm text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
              {t("clear")}
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
