// Switch for the team reports (backlog 315): each person's figures per WhatsApp number, in the detail on Analytics > Team, and
// recording when members are online, away or busy, which an owner or admin still has to turn on per workspace
// (the note to staff, turning off and deleting do not need it). Web only.
// Default off; exactly 'true' turns it on. Pure, no imports.

/** True only when TEAM_REPORTS_ENABLED is exactly 'true'. */
export function teamReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEAM_REPORTS_ENABLED === 'true';
}
