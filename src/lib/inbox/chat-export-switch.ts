/**
 * Chat export with a date range, more formats, attachments and a prepared file (v3.0-f).
 *
 * CHAT_EXPORT_V2_ENABLED (web and worker, worker first; off unless exactly "true"). Off: the chat export route sends
 * the same CSV as before, the new routes answer 404, and a job still queued is marked failed. Client-safe.
 */
export function chatExportV2Enabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CHAT_EXPORT_V2_ENABLED === 'true';
}

export const CHAT_EXPORT_FORMATS = ['csv', 'xlsx', 'txt'] as const;
export type ChatExportFormat = (typeof CHAT_EXPORT_FORMATS)[number];

export function isChatExportFormat(value: unknown): value is ChatExportFormat {
  return (CHAT_EXPORT_FORMATS as readonly unknown[]).includes(value);
}
