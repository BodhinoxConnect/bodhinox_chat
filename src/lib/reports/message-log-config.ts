// Switch, limits and closed lists of the message log (v1.3-n, Analytics > Message log). Pure, so the
// server and the browser share it.

/** On only when MESSAGE_LOG_ENABLED is exactly 'true' (web and worker). */
export const messageLogEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.MESSAGE_LOG_ENABLED === 'true';

/** Longest range of one query or export. */
export const MESSAGE_LOG_MAX_DAYS = 90;
export const MESSAGE_LOG_PAGE_SIZE = 50;
export const MESSAGE_LOG_PAGE_MAX = 100;
/**
 * Outgoing messages one statement reads before the filters apply. A filter few messages match then costs
 * many short statements, never one that walks the whole range.
 */
export const MESSAGE_LOG_SCAN_ROWS = 20_000;
/** A page request stops starting statements after this long; its next_cursor continues the search. */
export const MESSAGE_LOG_PAGE_BUDGET_MS = 3_000;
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

/**
 * What a public API send adds to its stored interactive_payload so the log can name it; null for any
 * other send, and for every send while the log is off (rows are then stored as before v1.3-n).
 */
export const apiSendMarker = (source: string | undefined): { sent_via: 'api' } | null =>
  source === 'api' && messageLogEnabled() ? { sent_via: 'api' } : null;
