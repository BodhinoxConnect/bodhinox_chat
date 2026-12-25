"use client"

import * as React from "react"

/**
 * Marks a sideways-scrolling row with data-fade="start" / "end" / "start end" while there is more
 * to scroll on that side, so studio.css (.edge-fade-x) can fade the cut-off edge. Without it a tab
 * or chip row just stops at the screen edge and the last item looks broken. Returns a ref callback,
 * so it also works when the row mounts later than the component that owns it. 'y' does the same for
 * a list that scrolls up and down (.edge-fade-y; start is the top).
 */
export function useEdgeFade<T extends HTMLElement>(axis: "x" | "y" = "x"): React.RefCallback<T> {
  return React.useCallback((el: T | null) => {
    if (!el) return
    const update = () => {
      const max = axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth
      const at = axis === "y" ? el.scrollTop : el.scrollLeft
      const parts: string[] = []
      if (at > 4) parts.push("start")
      if (max - at > 4) parts.push("end")
      if (parts.length) el.setAttribute("data-fade", parts.join(" "))
      else el.removeAttribute("data-fade")
    }
    update()
    el.addEventListener("scroll", update, { passive: true })
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update)
    observer?.observe(el)
    if (axis === "y") for (const child of el.children) observer?.observe(child)
    else if (el.firstElementChild) observer?.observe(el.firstElementChild)
    return () => {
      el.removeEventListener("scroll", update)
      observer?.disconnect()
    }
  }, [axis])
}
