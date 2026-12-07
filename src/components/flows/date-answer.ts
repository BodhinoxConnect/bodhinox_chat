/**
 * The "Date" answer type's options on an Ask question step (docs/v1-ui/DATE_ANSWER_PLAN.md):
 * quick choices, a calendar, which days are allowed. The editor and the Preview read them here.
 *
 * The live chat does not act on these yet (System A's engine part): until it does, customers
 * type the date, and the editor says so.
 */

export type DateQuick = "today" | "tomorrow";
export type DateWindow = "any" | "future";

export interface DateAnswer {
  quick: DateQuick[];
  calendar: boolean;
  window: DateWindow;
  /** How many days ahead may be picked (counting today), or null for no limit. */
  maxDays: number | null;
  skipClosed: boolean;
}

/** The recommended setup, applied when an author switches a question's answer to Date. */
export const DATE_ANSWER_DEFAULTS = {
  date_quick: ["today", "tomorrow"] as DateQuick[],
  date_calendar: true,
  date_window: "future" as DateWindow,
  date_max_days: 60,
  date_skip_closed: true,
};

/** A date step's options; a step saved before these options existed reads as plain typing. */
export function readDateAnswer(cfg: Record<string, unknown>): DateAnswer {
  const quick = Array.isArray(cfg.date_quick) ? cfg.date_quick.filter((q): q is DateQuick => q === "today" || q === "tomorrow") : [];
  const max = typeof cfg.date_max_days === "number" && Number.isFinite(cfg.date_max_days) && cfg.date_max_days > 0 ? Math.round(cfg.date_max_days) : null;
  return {
    quick,
    calendar: cfg.date_calendar === true,
    window: cfg.date_window === "future" ? "future" : "any",
    maxDays: max,
    skipClosed: cfg.date_skip_closed === true,
  };
}

/** Whether the step offers taps (quick choices or a calendar) rather than typing only. */
export function offersDateTaps(answer: DateAnswer): boolean {
  return answer.quick.length > 0 || answer.calendar;
}

/** A local date as YYYY-MM-DD (for <input type="date"> bounds). */
export function isoDay(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** A local date as DD/MM/YYYY, a format the date check accepts. */
export function typedDay(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(date.getDate())}/${p(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/** Today plus `days`, at local midnight. */
export function dayFromToday(days: number, now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
}

/** The calendar's first and last pickable day (YYYY-MM-DD), or undefined for no bound. */
export function dateBounds(answer: DateAnswer, now = new Date()): { min?: string; max?: string } {
  return {
    min: answer.window === "future" ? isoDay(dayFromToday(0, now)) : undefined,
    max: answer.maxDays ? isoDay(dayFromToday(answer.maxDays - 1, now)) : undefined,
  };
}
