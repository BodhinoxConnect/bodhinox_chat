// Switch for the inbox reports (backlog 318): after hours, chats closed without an answer, messages by kind, charged or free, under
// Analytics > Conversations and their APIs on web; on the worker, keeping Meta's detailed price reason (messages.pricing_subtype).
// Default off; exactly 'true' turns it on. Pure, no imports, so the browser and the webhook code share it.

/** True only when INBOX_REPORTS_ENABLED is exactly 'true'. */
export function inboxReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_REPORTS_ENABLED === 'true';
}

/** Longest period: these reports read messages, like the message log. */
export const INBOX_REPORT_MAX_DAYS = 90;
/** Chats closed without an answer listed at once: what one bulk action takes (src/lib/inbox/bulk-actions.ts MAX_BULK_IDS). */
export const UNANSWERED_LIMIT = 500;
