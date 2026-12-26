// Tells the server that a reply is being written (A02, 209), so the customer sees "typing": at most every 20 seconds for a
// chat, kept here so that leaving the chat and coming back does not ask again. The answer does not matter.
import { authFetch } from '@/lib/auth/client';

const EVERY_MS = 20_000;
const lastAsked = new Map<string, number>();

export function tellCustomerTyping(conversationId: string, now = Date.now()): void {
  if (now - (lastAsked.get(conversationId) ?? -Infinity) < EVERY_MS) return;
  lastAsked.set(conversationId, now);
  void authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/typing`, { method: 'POST' }).catch(() => {});
}
