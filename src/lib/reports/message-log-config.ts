// Switch, limits and closed lists of the message log (v1.3-n, Analytics > Message log). Pure, so the
// server and the browser share it.

/** On only when MESSAGE_LOG_ENABLED is exactly 'true' (web and worker). */
export const messageLogEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.MESSAGE_LOG_ENABLED === 'true';

/** Longest range of one query or export. */
export const MESSAGE_LOG_MAX_DAYS = 90;
export const MESSAGE_LOG_PAGE_SIZE = 50;
export const MESSAGE_LOG_PAGE_MAX = 100;
export const MESSAGE_LOG_EXPORT_MAX_ROWS = 500_000;
export const MESSAGE_LOG_EXPORT_CHUNK = 5_000;
/** An export stops reading after this long; its file is then marked truncated. */
export const MESSAGE_LOG_EXPORT_BUDGET_MS = 10 * 60_000;
export const MESSAGE_LOG_EXPORT_TTL_DAYS = 7;
/** Contacts one exact phone search may resolve to. */
export const MESSAGE_LOG_MAX_CONTACTS = 10;

/** Who or what sent a message (MESSAGE_SOURCE_SQL in message-log.ts). */
export const MESSAGE_LOG_SOURCES = ['campaign', 'ai', 'automation', 'api', 'team', 'phone_app', 'system'] as const;
export type MessageLogSource = (typeof MESSAGE_LOG_SOURCES)[number];

/** Every messages.status (messages_status_check). */
export const MESSAGE_LOG_STATUSES = ['sending', 'sent', 'delivered', 'read', 'failed', 'unknown'] as const;
export type MessageLogStatus = (typeof MESSAGE_LOG_STATUSES)[number];
