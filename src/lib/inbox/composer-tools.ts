/**
 * INBOX_COMPOSER_TOOLS_ENABLED (web, off unless exactly "true"): the inbox writing tools of batch A02, the link preview,
 * files in saved replies, private saved replies and template stars. Off: their routes and body fields answer 404 (a private
 * reply stays private: the database keeps it so), POST /api/whatsapp/send ignores `link_preview` and the composer is as before.
 * Client-safe: no imports.
 */
export function composerToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_COMPOSER_TOOLS_ENABLED === 'true';
}
