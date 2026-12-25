/**
 * INBOX_COMPOSER_TOOLS_ENABLED (web, off unless exactly "true"): the inbox writing tools of batch A02, first of all the
 * link preview. Off: their routes answer 404, POST /api/whatsapp/send ignores `link_preview` and the composer is as before.
 * Client-safe: no imports.
 */
export function composerToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_COMPOSER_TOOLS_ENABLED === 'true';
}
