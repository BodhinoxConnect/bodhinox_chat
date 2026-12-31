/**
 * INBOX_FIND_TOOLS_ENABLED (web, off unless exactly "true"): finding and arranging, batch A03. Shared views with folders and a
 * team default, the inbox layout of each member, archived alerts, the search of people, notes and tickets, open chats of each
 * member. Off: those routes answer 404, an alert cannot be archived, and saved views answer as private ones: shared ones stay
 * stored, each member sees only their own, and the rules of a view shared earlier (team default, phone number) still hold.
 * The browser reads it as `findTools` in the workspace channel state (channels/workspace.ts). Client-safe: no imports.
 */
export function findToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_FIND_TOOLS_ENABLED === 'true';
}
