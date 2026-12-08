/**
 * Answer expiry on an Ask Question (`collect_input`) step: stop waiting for
 * the answer after `expire_after_hours` and follow `exhausted_next`, the same
 * port the step uses when its attempts run out. Stored in the step's config
 * JSON (no column). Steps saved without it wait exactly as before.
 *
 * Pure: the validator, the canvas and the engine share it. The engine runs it
 * through its durable `flow.timer` reply timeout (engine/control.ts).
 */

/** 1 hour – 7 days, the same ceiling as a reply timeout (10,080 minutes). */
export const ANSWER_EXPIRY_MAX_HOURS = 168;

export function isValidExpiryHours(hours: unknown): hours is number {
  return typeof hours === "number" && Number.isInteger(hours) && hours >= 1 && hours <= ANSWER_EXPIRY_MAX_HOURS;
}

/** A valid, wired answer expiry with the port it follows, else null. */
export function answerExpiry(nodeType: string, config: Record<string, unknown>): { hours: number; next: string } | null {
  if (nodeType !== "collect_input") return null;
  const { expire_after_hours: hours, exhausted_next: next } = config;
  return isValidExpiryHours(hours) && typeof next === "string" && next ? { hours, next } : null;
}
