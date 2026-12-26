"use client"

/**
 * Two to four choices (Apple's way): a segmented control with a sliding selected pill. A radio group
 * for assistive tech; arrow keys, Home and End move and select (skipping disabled options). Scrolls
 * sideways when it does not fit; 44px items on touch screens (studio.css). The look matches the
 * section tabs (src/components/layout/section-tabs.tsx).
 */

import * as React from "react"
import { useDirection } from "@/components/app-direction"

import { cn } from "@/lib/utils"
import { SlidingPill } from "@/components/ui/sliding-pill"
import { useEdgeFade } from "@/components/ui/use-edge-fade"

export type SegmentedOption<T extends string> = {
  value: T
  label: React.ReactNode
  count?: number
  disabled?: boolean
}

export type SegmentedControlProps<T extends string> = {
  value: T
  onValueChange: (value: T) => void
  options: SegmentedOption<T>[]
  "aria-label": string
  size?: "sm" | "md"
  /** Long labels break onto a second line instead of scrolling out of sight. */
  wrap?: boolean
  className?: string
}

/**
 * The option a key press moves to, or null when the key is not a navigation key or nothing is
 * enabled. Arrow keys wrap around; Home and End go to the first and last enabled option.
 */
export function nextIndex(current: number, key: string, disabled: readonly boolean[]): number | null {
  const count = disabled.length
  if (count === 0 || disabled.every(Boolean)) return null
  const step = (from: number, delta: 1 | -1) => {
    let index = from
    for (let i = 0; i < count; i++) {
      index = (index + delta + count) % count
      if (!disabled[index]) return index
    }
    return null
  }
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return step(current, 1)
    case "ArrowLeft":
    case "ArrowUp":
      return step(current, -1)
    case "Home":
      return step(-1, 1)
    case "End":
      return step(count, -1)
    default:
      return null
  }
}

export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  "aria-label": ariaLabel,
  size = "md",
  wrap = false,
  className,
}: SegmentedControlProps<T>) {
  const rtl = useDirection() === "rtl"
  const fadeRef = useEdgeFade<HTMLDivElement>()
  const itemRefs = React.useRef<(HTMLButtonElement | null)[]>([])
  const selectedIndex = options.findIndex((option) => option.value === value)

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    // The right arrow goes to the option on the right, which is the previous one in a right-to-left language.
    const key = rtl ? ({ ArrowRight: "ArrowLeft", ArrowLeft: "ArrowRight" }[event.key] ?? event.key) : event.key
    const target = nextIndex(index, key, options.map((option) => !!option.disabled))
    if (target === null) return
    event.preventDefault()
    itemRefs.current[target]?.focus()
    onValueChange(options[target].value)
  }

  // Roving tab stop: the selected option, or the first enabled one when nothing is selected.
  const tabStop = selectedIndex >= 0 && !options[selectedIndex]?.disabled
    ? selectedIndex
    : options.findIndex((option) => !option.disabled)

  return (
    <div
      ref={fadeRef}
      data-slot="segmented-control"
      className={cn("edge-fade-x max-w-full overflow-x-auto [scrollbar-width:none]", className)}
    >
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        className={cn("relative inline-flex gap-0.5 rounded-xl bg-muted p-[3px]", wrap ? "max-w-full" : "min-w-max")}
      >
        <SlidingPill />
        {options.map((option, index) => {
          const checked = index === selectedIndex
          return (
            <button
              key={option.value}
              ref={(node) => {
                itemRefs.current[index] = node
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              data-slot="segmented-item"
              data-wrap={wrap || undefined}
              data-state={checked ? "checked" : "unchecked"}
              disabled={option.disabled}
              tabIndex={index === tabStop ? 0 : -1}
              onClick={() => {
                if (!checked) onValueChange(option.value)
              }}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={cn(
                "relative z-10 flex items-center justify-center gap-1.5 rounded-[9px] font-medium whitespace-nowrap transition-colors duration-(--motion-fast) outline-none focus-visible:outline-2 focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-40",
                size === "sm" ? "h-7 px-3 text-[12px]" : "h-8 px-3.5 text-[13px]",
                "pointer-coarse:h-11",
                wrap && "h-auto min-h-8 py-1 whitespace-normal pointer-coarse:h-auto pointer-coarse:min-h-11",
                checked ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                // Before the pill is measured (first paint), the selected item draws its own background.
                checked && "bg-card shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-[#3a3a3e]"
              )}
            >
              {option.label}
              {option.count !== undefined ? (
                <span className="text-xs tabular-nums text-muted-foreground">{option.count}</span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}
