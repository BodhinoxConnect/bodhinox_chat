"use client"

import * as React from "react"

/** Past this distance (px) or speed (px per ms) a drag down closes the sheet, as on iPhone. */
const CLOSE_AT = 110
const CLOSE_SPEED = 0.6

/**
 * The grabber at the top of a sheet on a phone: drag it down and the sheet follows the finger, then
 * closes or springs back. Closing goes through Escape, so a window that asks about unsaved changes
 * still asks. Touch only; the keyboard has Escape and the close button.
 */
export function SheetGrabber() {
  const drag = React.useRef<{ y: number; at: number; sheet: HTMLElement } | null>(null)
  const end = (event: React.PointerEvent, cancelled = false) => {
    const from = drag.current
    drag.current = null
    if (!from) return
    const { sheet } = from
    const dy = Math.max(0, event.clientY - from.y)
    const reset = () => { sheet.style.transition = ""; sheet.style.translate = "" }
    if (cancelled || (dy < CLOSE_AT && dy / Math.max(1, event.timeStamp - from.at) < CLOSE_SPEED)) {
      sheet.style.transition = "translate 380ms cubic-bezier(.32, .72, 0, 1)"
      sheet.style.translate = "0 0"
      window.setTimeout(reset, 380)
      return
    }
    sheet.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
    // A dialog's closing animation starts from where the finger left it; a sheet, or one that stays open, lets go.
    window.setTimeout(() => {
      if (sheet.dataset.slot === "dialog-content" && sheet.hasAttribute("data-closed")) return
      reset()
    }, 40)
  }
  return (
    <div
      aria-hidden
      data-slot="sheet-grabber"
      className="absolute inset-x-16 top-0 z-10 flex h-6 touch-none justify-center pt-1.5 sm:hidden"
      onPointerDown={(event) => {
        const sheet = event.currentTarget.closest<HTMLElement>("[data-slot=dialog-content], [data-slot=sheet-content]")
        if (!sheet) return
        drag.current = { y: event.clientY, at: event.timeStamp, sheet }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (!drag.current) return
        const { sheet, y } = drag.current
        sheet.style.transition = "none"
        sheet.style.translate = `0 ${Math.max(0, event.clientY - y)}px`
      }}
      onPointerUp={end}
      onPointerCancel={(event) => end(event, true)}
    >
      <span className="h-[5px] w-9 rounded-full bg-foreground/25" />
    </div>
  )
}
