/**
 * INBOX_TEAM_TOOLS_ENABLED (worker first, then web, off unless exactly "true"): team and assignment, batch A03. So far: new
 * chats and calls go to the contact's owner first (233, owner-route.ts and calls/ring-targets.ts), where the workspace chose
 * it (workspace_inbox_settings.route_to_contact_owner). Off: chats and calls are given out as before, the setting is absent
 * from the settings answers and ignored, and what was stored stays. Client-safe: no imports.
 */
export function teamToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_TEAM_TOOLS_ENABLED === 'true';
}
