// Backlog 73: a contact_date flow may start a number of days before the date (trigger setting
// `days_before`, 1 to 365). Pure and shared by the worker (contact-event-start.ts), the publish
// validator and the builder's form.

/** The most days before the date a flow can start. */
export const DATE_DAYS_BEFORE_MAX = 365;

/** The days-before switch (docs/release/feature-flags.md). Default off; needs AUTOMATION_RULES_INTO_FLOWS_ENABLED too. */
export function flowDateDaysBeforeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_DATE_DAYS_BEFORE_ENABLED?.trim() === 'true';
}

/**
 * How many days before the date a contact_date trigger starts: 0 when nothing is stored (on the day),
 * 1 to 365, or null for anything else. Null must never be read as "on the day": a text written for a
 * week before would then go out on the day itself.
 */
export function daysBeforeOf(config: Record<string, unknown>): number | null {
  const days = config.days_before;
  if (days === undefined) return 0;
  return typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= DATE_DAYS_BEFORE_MAX ? days : null;
}

/** The calendar date `days` after `date` (both YYYY-MM-DD); clock changes play no part. */
export function addCalendarDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}
