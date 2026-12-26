/**
 * "Clear messages" and "Delete chat" in the chat menu (A01 feature 225).
 *
 * INBOX_CHAT_DELETE_ENABLED (web, off unless exactly "true"): owners and admins can remove every message of a chat, or
 * the chat itself, for good. Off: no menu entries, and the route answers 404. A request already accepted is finished by
 * the worker whatever the switch says then. The work itself is in chat-delete-job.ts.
 * Client-safe: no imports.
 */
export function chatDeleteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_CHAT_DELETE_ENABLED === 'true';
}

export type ChatDeleteAction = 'clear' | 'delete';

export const isChatDeleteAction = (value: unknown): value is ChatDeleteAction => value === 'clear' || value === 'delete';
