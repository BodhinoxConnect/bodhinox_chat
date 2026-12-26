/**
 * The inbox's quick-chat strip: which chats it shows and in what order. Shared by the browser
 * (the strip) and the server (each member's saved choice, member_preferences.inbox_strip_mode).
 *
 * The member's pinned chats always come first, then the chosen mode fills the rest, ten in all.
 * The strip shows five at a time.
 */
import { getSessionWindow } from '@/lib/inbox/session';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
import type { Conversation } from '@/types';
import { safeName } from '@/lib/ui/bidi';

/** Who the strip shows after the pins, in menu order; the first is the default. */
export const STRIP_MODES = ['expiring', 'recent', 'unread', 'mine', 'pinned'] as const;
export type StripMode = (typeof STRIP_MODES)[number];
export const DEFAULT_STRIP_MODE: StripMode = 'expiring';

/** The most avatars the strip holds, pins included, and how many show at once. */
export const STRIP_MAX = 10;
export const STRIP_PAGE_SIZE = 5;

export const isStripMode = (value: unknown): value is StripMode =>
  typeof value === 'string' && (STRIP_MODES as readonly string[]).includes(value);

/** A stored or requested mode read back; null (the default applies) when unset or unknown. */
export const storedStripMode = (value: unknown): StripMode | null => (isStripMode(value) ? value : null);

export interface StripWindow {
  remainingMs: number;
  /** Share of the 24 hours still left, 0..1. */
  share: number;
}

export interface StripItem {
  conversation: Conversation;
  pinned: boolean;
  /** The open 24-hour window; null once it has closed. */
  window: StripWindow | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function openWindow(conversation: Conversation, now: number): StripWindow | null {
  const { active, remainingMs } = getSessionWindow(conversation.last_customer_message_at, now);
  return active ? { remainingMs, share: Math.min(1, remainingMs / DAY_MS) } : null;
}

const time = (value: string | null | undefined) => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/** The customer wrote last: the chat is waiting on a reply. */
function waitingOnReply(conversation: Conversation): boolean {
  const customerAt = conversation.last_customer_message_at;
  return !!customerAt && (!conversation.last_reply_at || time(conversation.last_reply_at) < time(customerAt));
}

const newestFirst = (a: Conversation, b: Conversation) => time(b.last_message_at) - time(a.last_message_at);

/**
 * The strip's chats: the pins in pin order, then the mode's chats not already pinned, at most
 * STRIP_MAX in all.
 *  - expiring: waiting on a reply with the window open, closing soonest first.
 *  - recent: newest message first.
 *  - unread: unread chats (A01: also the ones the member marked unread for themselves), newest first.
 *  - mine: assigned to this member, newest first.
 *  - pinned: the pins only.
 */
export function pickStripItems({
  conversations,
  pinned,
  mode,
  now,
  userId,
}: {
  conversations: readonly Conversation[];
  pinned: readonly Conversation[];
  mode: StripMode;
  now: number;
  userId: string | null | undefined;
}): StripItem[] {
  const seen = new Set<string>();
  const items: StripItem[] = [];
  const add = (conversation: Conversation, isPinned: boolean) => {
    const id = conversation.id.toLowerCase();
    if (items.length >= STRIP_MAX || seen.has(id)) return;
    seen.add(id);
    items.push({ conversation, pinned: isPinned, window: openWindow(conversation, now) });
  };
  for (const conversation of pinned) add(conversation, true);

  let rest: Conversation[] = [];
  if (mode === 'expiring') {
    rest = conversations
      .filter((c) => waitingOnReply(c) && openWindow(c, now))
      .sort((a, b) => openWindow(a, now)!.remainingMs - openWindow(b, now)!.remainingMs);
  } else if (mode === 'recent') {
    rest = [...conversations].sort(newestFirst);
  } else if (mode === 'unread') {
    rest = conversations.filter((c) => c.unread_count > 0 || c.unread_for_me === true).sort(newestFirst);
  } else if (mode === 'mine') {
    rest = userId ? conversations.filter((c) => c.assigned_agent_id === userId).sort(newestFirst) : [];
  }
  for (const conversation of rest) add(conversation, false);
  return items;
}

/** How many pages of STRIP_PAGE_SIZE the strip has (at least one, so an empty strip still has a page). */
export const stripPageCount = (count: number) => Math.max(1, Math.ceil(count / STRIP_PAGE_SIZE));

/**
 * What the strip calls a contact: their name, else their number or username; null when there is
 * neither (the strip then says "Unknown contact"). `hasName` is false when only a number or
 * username is known, so the avatar shows a person glyph instead of digits as initials.
 */
export function stripContactName(conversation: Conversation): { label: string | null; hasName: boolean } {
  const contact = conversation.contact;
  const name = safeName(contact?.name);
  if (name) return { label: name, hasName: true };
  const handle = contact ? contactHandle(contact).trim() : '';
  return { label: handle || null, hasName: false };
}
