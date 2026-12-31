/**
 * INBOX_TEAM_TOOLS_ENABLED (worker first, then web, off unless exactly "true"): team and assignment, batch A03. New
 * chats and calls go to the contact's owner first (233, owner-route.ts and calls/ring-targets.ts), where the workspace chose
 * it (workspace_inbox_settings.route_to_contact_owner). Off: chats and calls are given out as before, the setting is absent
 * from the settings answers and ignored, and what was stored stays.
 *
 * Members can also turn on email and push for chats assigned to them (236, notifications/assignment-alert.ts), both off until
 * they do. Off: the alert is not listed or accepted in the settings, and a job from a stored choice sends nothing.
 *
 * WhatsApp text replies written by a member can start with their name (235, customer-name.ts), where the workspace chose it
 * (show_agent_name). Off: the setting and the member's name are not listed or accepted, and texts go out as before.
 * Client-safe: no imports.
 */
export function teamToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_TEAM_TOOLS_ENABLED === 'true';
}
