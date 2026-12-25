// v3.0-e: the switch and names of the business-hours first reply measure. Pure (client-safe).

/** Exactly 'true' turns it on. Worker first (it measures), then web (it shows and starts measuring). */
export const replyOpenTimesEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.REPORT_BUSINESS_HOURS_ENABLED === 'true';

/** 'clock' = wall-clock time; 'open' = only the time the chat's hours were open. */
export const REPLY_MEASURES = ['clock', 'open'] as const;
export type ReplyMeasure = (typeof REPLY_MEASURES)[number];

export function isReplyMeasure(value: unknown): value is ReplyMeasure {
  return typeof value === 'string' && (REPLY_MEASURES as readonly string[]).includes(value);
}

/** What the analytics screens need: null `since` = this workspace has not started measuring. */
export interface ReplyTimeInfo {
  since: string | null;
  defaultMeasure: ReplyMeasure;
}
