// A01 (213): the member's own unread mark on a chat, beside the team's unread count.
import type { Conversation } from '@/types';
import { putUnreadForMe } from './chat-tools-api';

const last = new Map<string, Promise<unknown>>();

/** Saves the mark; the changes of one chat go one after the other, so opening it and then marking it ends as marked. */
export function saveOwnUnread(conversationId: string, unread: boolean): Promise<void> {
  const saved = (last.get(conversationId) ?? Promise.resolve()).then(() => putUnreadForMe(conversationId, unread));
  const settled = saved.catch(() => undefined).then(() => {
    if (last.get(conversationId) === settled) last.delete(conversationId);
  });
  last.set(conversationId, settled);
  return saved;
}

/** The rows with the mark set or cleared; the same rows when nothing changes. */
export function withOwnUnread(rows: Conversation[], conversationId: string, unread: boolean): Conversation[] {
  return rows.some((c) => c.id === conversationId && (c.unread_for_me === true) !== unread)
    ? rows.map((c) => (c.id === conversationId ? { ...c, unread_for_me: unread } : c))
    : rows;
}

/** "Mark as read" takes away only the member's own mark: nothing is unread for the team, or they may not change that. */
export function readsOwnOnly(conversation: Conversation, canReply: boolean): boolean {
  return conversation.unread_for_me === true && (!canReply || conversation.unread_count === 0);
}
