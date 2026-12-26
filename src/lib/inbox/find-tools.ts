/**
 * INBOX_FIND_TOOLS_ENABLED (web, off unless exactly "true"): finding and arranging, batch A03. Shared views with folders and a
 * team default, the inbox layout of each member, archived alerts. Off: the layout route answers 404, saved views answer and
 * behave as private ones: shared ones stay stored, each member sees only their own, and the rules of a view shared earlier
 * (team default, phone number) still hold. An alert cannot be archived.
 * The browser reads it as `findTools` in the workspace channel state (channels/workspace.ts). Client-safe: no imports.
 */
export function findToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_FIND_TOOLS_ENABLED === 'true';
}
