// Switch for the team reports (backlog 315): each person's figures per WhatsApp number, in the detail on Analytics > Team. Web only.
// Default off; exactly 'true' turns it on. Pure, no imports.

/** True only when TEAM_REPORTS_ENABLED is exactly 'true'. */
export function teamReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEAM_REPORTS_ENABLED === 'true';
}
