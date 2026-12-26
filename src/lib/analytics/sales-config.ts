// Switch for the "Sales" report (backlog 319): Analytics > Sales, its tab and GET /api/analytics/sales.
// Web only, default off; exactly 'true' turns it on. Pure, no imports.

/** True only when SALES_REPORTS_ENABLED is exactly 'true'. */
export function salesReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SALES_REPORTS_ENABLED === 'true';
}
