import { useCallback, useRef, type Ref } from "react"

/**
 * Lets a window animate away when its page simply stops rendering it (`{open && <Sheet open …>}`), which gives the
 * library no time to close it. A lifeless copy, out of reach of the pointer, keyboard and screen readers, plays the exit
 * and is removed. A window that closes the normal way already has its exit and gets no copy.
 */
export function useExitGhost<T extends HTMLElement>(ref?: Ref<T>) {
  const node = useRef<T | null>(null)
  // A detached element forgets how far it was scrolled, so it is noted as it happens.
  const scrolled = useRef(new Map<Element, number>())
  return useCallback((el: T | null) => {
    const old = node.current
    node.current = el
    if (el) {
      const tops = scrolled.current
      tops.clear()
      el.addEventListener("scroll", (e) => tops.set(e.target as Element, (e.target as Element).scrollTop), { capture: true, passive: true })
    }
    if (ref) assign(ref, el)
    if (!el && old) leave(old, scrolled.current)
  }, [ref])
}

function assign<T>(ref: Ref<T>, el: T | null) {
  if (typeof ref === "function") ref(el)
  else if (ref) ref.current = el
}

function leave(el: HTMLElement, tops: Map<Element, number>) {
  if (!el.hasAttribute("data-open") || el.hasAttribute("data-ending-style") || typeof el.animate !== "function") return
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
  const slot = el.dataset.slot
  // After React's commit, before the next paint. Still connected means it was not removed (Strict Mode's second pass).
  queueMicrotask(() => {
    if (el.isConnected) return
    const ghost = el.cloneNode(true) as HTMLElement
    for (const child of [ghost, ...ghost.querySelectorAll("*")]) for (const name of ["id", "role", "name", "autofocus", "data-testid"]) child.removeAttribute(name)
    ghost.inert = true
    ghost.setAttribute("aria-hidden", "true")
    ghost.style.pointerEvents = "none"
    ghost.style.animation = "none"
    ghost.style.transition = "none"
    document.body.append(ghost)
    const originals = [el, ...el.querySelectorAll("*")]
    const copies = [ghost, ...ghost.querySelectorAll("*")]
    originals.forEach((part, i) => { const top = tops.get(part); if (top) copies[i].scrollTop = top })
    const phone = window.matchMedia("(max-width: 1023px)").matches
    const side = el.dataset.side
    const away = slot?.endsWith("overlay") ? { opacity: 0 }
      : slot === "dialog-content" && !phone ? { opacity: 0, scale: 0.92 }
      : phone || side === "bottom" ? { translate: "0 calc(100% + 24px)" }
      : side === "top" ? { translate: "0 calc(-100% - 24px)" }
      : { translate: side === "left" ? "calc(-100% - 24px) 0" : "calc(100% + 24px) 0", opacity: 0 }
    const exit = ghost.animate([{}, away], { duration: slot === "dialog-content" && !phone ? 180 : 260, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" })
    exit.onfinish = exit.oncancel = () => ghost.remove()
  })
}
