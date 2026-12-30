// Switch for the WhatsApp spend report (backlog 321): Analytics > Spend and its API on web; on the worker, reading Meta's figures in
// weeks, by number and up to one year back. Default off; exactly 'true' turns it on. Pure, no imports.

/** True only when WHATSAPP_SPEND_REPORT_ENABLED is exactly 'true'. */
export function whatsappSpendReportEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_SPEND_REPORT_ENABLED === 'true';
}

const HOUR_MS = 3_600_000;
/** The oldest day asked for. With the extra day before it a question still begins less than a year ago, which is as far as Meta goes. */
export const HISTORY_DAYS = 363;
/** The newest day that is over in every zone from UTC-10 on: the zone of a WhatsApp account is not known here. */
export const lastEndedDay = (now: number) => new Date(now - 34 * HOUR_MS).toISOString().slice(0, 10);
/** The newest day that has ended and that a daily run has had the time to read since. Younger days are still open: their figures can change. */
export const lastSettledDay = (now: number) => lastEndedDay(now - 24 * HOUR_MS);

/** How long figures per number are kept (src/lib/jobs/data-retention.ts). */
export const NUMBER_COST_KEEP_MONTHS = 25;
