import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { clockParts, wheelSettle } from "./wheel-settle"

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it("applies the number once the wheel rests, and only once", () => {
  const pick = vi.fn()
  const wheel = wheelSettle(pick)
  wheel.moved(3)
  vi.advanceTimersByTime(60)
  wheel.moved(4)
  vi.advanceTimersByTime(60)
  expect(pick).not.toHaveBeenCalled()
  vi.advanceTimersByTime(60)
  wheel.finish()
  expect(pick.mock.calls).toEqual([[4]])
})

it("applies a waiting number when the picker closes before the wheel rests", () => {
  const pick = vi.fn()
  const wheel = wheelSettle(pick)
  wheel.moved(7)
  const latest = vi.fn()
  wheel.applyTo(latest)
  wheel.finish()
  vi.advanceTimersByTime(500)
  expect(latest.mock.calls).toEqual([[7]])
  expect(pick).not.toHaveBeenCalled()
})

it("applies nothing on closing when the wheel is back on the choice, or never moved", () => {
  const pick = vi.fn()
  const wheel = wheelSettle(pick)
  wheel.finish()
  wheel.moved(7)
  wheel.moved(null)
  wheel.finish()
  expect(pick).not.toHaveBeenCalled()
})

it("keeps both columns when hour and minute are applied together", () => {
  const clock = clockParts(9, 0)
  expect(clock.set({ hour: 14 })).toBe("14:00")
  expect(clock.set({ minute: 35 })).toBe("14:35")
})
