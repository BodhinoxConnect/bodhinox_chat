"use client"

/**
 * The spinning time picker of iOS: hours, minutes and, where the language uses it, AM/PM. The value is "HH:mm" (24
 * hours). Scroll or tap a number; with the keyboard, arrows step and typed digits set it.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useLocale } from "next-intl"

import { clockParts, wheelSettle } from "@/components/ui/wheel-settle"
import { cn } from "@/lib/utils"

const ROW = 36
const pad = (n: number) => String(n).padStart(2, "0")

function Column({ label, items, index, onPick }: { label: string; items: string[]; index: number; onPick: (index: number) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [wheel] = useState(() => wheelSettle())
  useEffect(() => { wheel.applyTo(onPick) }, [wheel, onPick])
  const typed = useRef({ text: "", at: 0 })
  useEffect(() => {
    const el = box.current
    if (el && Math.round(el.scrollTop / ROW) !== index) el.scrollTop = index * ROW
  }, [index])
  // Closing the picker right after a scroll still applies the number in the middle.
  useEffect(() => () => wheel.finish(), [wheel])
  // The number resting in the middle is the choice, once the wheel has stopped.
  const settle = () => {
    const el = box.current
    if (!el) return
    const next = Math.min(items.length - 1, Math.max(0, Math.round(el.scrollTop / ROW)))
    wheel.moved(next === index ? null : next)
  }
  // A tapped or typed number is the choice itself, never one the wheel would pass on its way there.
  const choose = (next: number) => {
    wheel.moved(null)
    if (box.current) box.current.scrollTop = next * ROW
    onPick(next)
  }
  const onKey = (e: KeyboardEvent) => {
    const last = items.length - 1
    let next = -1
    if (e.key === "ArrowUp") next = index === 0 ? last : index - 1
    else if (e.key === "ArrowDown") next = index === last ? 0 : index + 1
    else if (e.key === "Home") next = 0
    else if (e.key === "End") next = last
    else if (/^\d$/.test(e.key)) {
      const now = e.timeStamp
      const text = (now - typed.current.at < 900 ? typed.current.text : "").slice(-1) + e.key
      typed.current = { text, at: now }
      next = items.findIndex((item) => Number(item) === Number(text))
      if (next < 0) next = items.findIndex((item) => Number(item) === Number(e.key))
      if (next < 0) return
    } else return
    e.preventDefault()
    choose(next)
  }
  return (
    <div ref={box} role="spinbutton" tabIndex={0} aria-label={label} aria-valuenow={index} aria-valuemin={0} aria-valuemax={items.length - 1} aria-valuetext={items[index]}
      onScroll={settle} onKeyDown={onKey}
      className="relative h-45 min-w-14 flex-1 snap-y snap-mandatory overflow-y-auto overscroll-contain rounded-xl outline-none [scrollbar-width:none] focus-visible:ring-2 focus-visible:ring-primary/60">
      <div aria-hidden style={{ paddingBlock: ROW * 2 }}>
        {items.map((item, i) => (
          <div key={item} onClick={() => choose(i)}
            className={cn("flex h-9 cursor-pointer snap-center items-center justify-center text-lg tabular-nums transition-colors select-none", i === index ? "font-semibold text-foreground" : "text-muted-foreground")}>
            {item}
          </div>
        ))}
      </div>
    </div>
  )
}

export function TimeWheel({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const locale = useLocale()
  const [hour, minute] = (/^\d{2}:\d{2}/.test(value) ? value : "09:00").split(":").map(Number)
  const words = useMemo(() => {
    const names = new Intl.DisplayNames(locale, { type: "dateTimeField" })
    const format = new Intl.DateTimeFormat(locale, { hour: "numeric", hour12: true })
    const period = (h: number) => format.formatToParts(new Date(2026, 0, 1, h)).find((p) => p.type === "dayPeriod")?.value ?? (h < 12 ? "AM" : "PM")
    return {
      twelve: new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 === true,
      hour: names.of("hour") ?? "", minute: names.of("minute") ?? "", period: names.of("dayPeriod") ?? "",
      am: period(9), pm: period(21),
    }
  }, [locale])
  const [clock] = useState(() => clockParts(hour, minute))
  useEffect(() => { clock.set({ hour, minute }) }, [clock, hour, minute])
  const set = (part: { hour?: number; minute?: number }) => onChange(clock.set(part))
  const hours = words.twelve ? Array.from({ length: 12 }, (_, i) => String(i || 12)) : Array.from({ length: 24 }, (_, i) => pad(i))
  return (
    <div dir="ltr" className="relative flex justify-center gap-1 [mask-image:linear-gradient(transparent,#000_35%,#000_65%,transparent)]">
      <span aria-hidden className="absolute inset-x-1 top-18 h-9 rounded-[10px] bg-foreground/[0.07]" />
      <Column label={words.hour} items={hours} index={words.twelve ? hour % 12 : hour} onPick={(i) => set({ hour: words.twelve ? i + (clock.now.hour >= 12 ? 12 : 0) : i })} />
      <Column label={words.minute} items={Array.from({ length: 60 }, (_, i) => pad(i))} index={minute} onPick={(i) => set({ minute: i })} />
      {words.twelve && <Column label={words.period} items={[words.am, words.pm]} index={hour >= 12 ? 1 : 0} onPick={(i) => set({ hour: (clock.now.hour % 12) + i * 12 })} />}
    </div>
  )
}
