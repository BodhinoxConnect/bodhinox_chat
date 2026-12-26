// A01 (213): the member's own unread mark on a chat, beside the team's unread count.
import type { Conversation } from '@/types';
import { putUnreadForMe, savesInOrder } from './chat-tools-api';

type Mark = { key: string; id: string; unread: boolean };

const inOrder = savesInOrder();
let tabs: BroadcastChannel | null = null;
// The marks saved here or in another tab, numbered: a list asked for before one of them may still hold the old one.
let changes = 0;
const known = new Map<string, { at: number; unread: boolean }>();

function note(id: string, unread: boolean) {
  changes += 1;
  known.set(id, { at: changes, unread });
}

function channel(): BroadcastChannel | null {
  if (!tabs && typeof window !== 'undefined' && window.BroadcastChannel) tabs = new window.BroadcastChannel('bodhinox-own-unread');
  return tabs;
}

/** The marks this member (`key`, useMutedKey) sets or clears in their other tabs, until the returned stop is called. */
export function onOwnUnread(key: string, listener: (conversationId: string, unread: boolean) => void): () => void {
  const from = channel();
  const receive = ({ data }: MessageEvent<Mark>) => {
    if (data?.key !== key) return;
    note(data.id, data.unread);
    listener(data.id, data.unread);
  };
  from?.addEventListener('message', receive);
  return () => from?.removeEventListener('message', receive);
}

/** Take it before asking the server for rows, and give it to withNewerMarks with the answer. */
export const ownMarksSoFar = () => changes;

/** The server's rows, with the marks that changed after they were asked for. */
export function withNewerMarks(rows: Conversation[], since: number): Conversation[] {
  return rows.map((row) => {
    const mark = known.get(row.id);
    return mark && mark.at > since ? { ...row, unread_for_me: mark.unread } : row;
  });
}

/** Saves the mark; the changes of one chat go one after the other, so opening it and then marking it ends as marked. Told to the member's other tabs. */
export async function saveOwnUnread(key: string, conversationId: string, unread: boolean): Promise<void> {
  await inOrder(conversationId, () => putUnreadForMe(conversationId, unread));
  note(conversationId, unread);
  channel()?.postMessage({ key, id: conversationId, unread } satisfies Mark);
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
