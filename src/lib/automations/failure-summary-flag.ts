/**
 * Switch for the daily or weekly summary of failed automations (v1.3-d). Off unless exactly "true" on web and
 * worker. Off: nothing is queued, read or sent, /api/account/failure-summary answers 404, and the settings card and
 * the 'automation_summary' choice are hidden. A stored cadence stays and is ignored.
 */
export function failureSummaryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AUTOMATION_FAILURE_SUMMARY_ENABLED === 'true';
}
