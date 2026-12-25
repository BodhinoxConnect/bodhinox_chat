/**
 * Where the keyboard starts in a window that opens. The first control, as usual, except when that is a help "i" (its
 * tip would pop open by itself) or a plain scrolling list: those carry data-skip-first-focus, and the window itself
 * takes the focus instead, so Tab still reaches them. Opened by touch, the window takes it too: a field would bring up
 * the phone's keyboard.
 */
export function firstFocus(openedBy?: string): true | HTMLElement {
  const popup = [...document.querySelectorAll<HTMLElement>("[data-slot=dialog-content][data-open],[data-slot=sheet-content][data-open]")].pop()
  const first = popup?.querySelector("button:not([disabled]),a[href],input:not([disabled]):not([type=hidden]),select,textarea,[tabindex='0']")
  return popup && (openedBy === "touch" || first?.hasAttribute("data-skip-first-focus")) ? popup : true
}
