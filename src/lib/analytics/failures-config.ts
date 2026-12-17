// Switch for the "Failed messages" report (v1.1-g): Analytics > Failed messages, its two read-only
// API routes and the Overview link. Web only, default off; exactly 'true' turns it on. Pure, no imports.

/** True only when FAILURE_REPORT_ENABLED is exactly 'true'. */
export function failureReportEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FAILURE_REPORT_ENABLED === 'true';
}

/** The longest range the report reads (a campaign is looked up at most this far before the range). */
export const FAILURE_REPORT_MAX_DAYS = 92;
