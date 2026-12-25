/** How long a wheel must rest before the number in its middle becomes the choice. */
const REST_MS = 110

/** Holds a wheel's choice until it rests. Closing the picker sooner applies it at once instead of losing it. */
export function wheelSettle(pick: (index: number) => void = () => {}) {
  let apply = pick
  let waiting: number | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = () => {
    clearTimeout(timer)
    const next = waiting
    waiting = null
    if (next !== null) apply(next)
  }
  return {
    /** Where the choice goes: the latest one, as it can change while a number waits. */
    applyTo(next: (index: number) => void) { apply = next },
    /** The wheel moved: `next` is the number in the middle, or null when that is already the choice. */
    moved(next: number | null) {
      clearTimeout(timer)
      waiting = next
      if (next !== null) timer = setTimeout(finish, REST_MS)
    },
    finish,
  }
}

/** One clock for the wheel's columns, so two of them applied together (on closing) both count. */
export function clockParts(hour: number, minute: number) {
  const now = { hour, minute }
  return {
    now,
    set(part: Partial<typeof now>) {
      Object.assign(now, part)
      return `${String(now.hour).padStart(2, "0")}:${String(now.minute).padStart(2, "0")}`
    },
  }
}
