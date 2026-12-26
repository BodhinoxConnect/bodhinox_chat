// Browser side of the chat tools (A01): links, stars, files, mute, unread for me, the list's order and why a forward was refused.
import { authFetch } from '@/lib/auth/client';
import type { ChatFile, ChatFilesPage } from '@/lib/inbox/chat-files';
import { isListSort, type ListSort } from '@/lib/inbox/inbox-filters';
import { messageFailureReason, sendFailureFields } from '@/lib/inbox/message-failure';
import { extrasRefusalOf, type ExtrasRefusal } from '@/lib/inbox/whatsapp-extras';
import type { StarredMessage, StarredPage } from '@/lib/inbox/stars';
import type { MediaKind } from '@/lib/inbox/media-library';
import type { MediaGalleryItem } from '@/lib/media/gallery';
import type { Message } from '@/types';

export type { ChatFile, StarredMessage };

/** Pages of 50 messages a link, a search hit, a star or a file may load before it gives up. */
export const JUMP_MAX_PAGES = 60;

export function chatLink(origin: string, conversationId: string, messageId?: string): string {
  const params = new URLSearchParams({ c: conversationId, ...(messageId ? { m: messageId } : {}) });
  return `${origin}/inbox?${params}`;
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await authFetch(url, { cache: 'no-store', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Sent in this tab when a star was removed outside its chat (the list over all chats), so an open chat reads its stars again. */
export const STARS_CHANGED = 'bodhinox:stars-changed';

/** One chat's stars, or every chat's with `conversationId` null. */
export function fetchStars(conversationId: string | null, cursor: string | null): Promise<StarredPage> {
  const params = new URLSearchParams({ ...(conversationId ? { conversation_id: conversationId, limit: '100' } : { limit: '50' }), ...(cursor ? { cursor } : {}) });
  return getJson<StarredPage>(`/api/inbox/stars?${params}`);
}

async function toggle(url: string, on: boolean): Promise<void> {
  const res = await authFetch(url, { method: on ? 'PUT' : 'DELETE' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** Saves the changes of one chat one after the other, so the last one made is the one that stays. */
export function savesInOrder() {
  const last = new Map<string, Promise<unknown>>();
  return (id: string, save: () => Promise<void>): Promise<void> => {
    const saved = (last.get(id) ?? Promise.resolve()).then(save);
    const settled = saved.catch(() => undefined).then(() => {
      if (last.get(id) === settled) last.delete(id);
    });
    last.set(id, settled);
    return saved;
  };
}

export const putStar = (messageId: string, starred: boolean) => toggle(`/api/inbox/messages/${encodeURIComponent(messageId)}/star`, starred);
export const putMute = (conversationId: string, muted: boolean) => toggle(`/api/conversations/${encodeURIComponent(conversationId)}/mute`, muted);
export const putUnreadForMe = (conversationId: string, unread: boolean) => toggle(`/api/conversations/${encodeURIComponent(conversationId)}/unread-for-me`, unread);

export const fetchMuted = () => getJson<{ conversation_ids: string[] }>('/api/inbox/muted').then((body) => body.conversation_ids);

const SORT_URL = '/api/account/preferences/inbox-sort';
/** The member's saved order of the chat list; null when never chosen. */
export const readListSort = () => getJson<{ sort: unknown }>(SORT_URL).then(({ sort }) => (isListSort(sort) ? sort : null));
export async function saveListSort(sort: ListSort): Promise<void> {
  const res = await authFetch(SORT_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sort }) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export function fetchChatFiles(conversationId: string, kind: MediaKind, q: string, cursor: string | null, signal: AbortSignal): Promise<ChatFilesPage> {
  const params = new URLSearchParams({ kind, limit: '30', ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) });
  return getJson<ChatFilesPage>(`/api/conversations/${encodeURIComponent(conversationId)}/files?${params}`, signal);
}

/** The row the thread and the viewer already know, from a file of the list. */
export function fileMessage(file: ChatFile, conversationId: string): Message {
  return {
    id: file.message_id,
    conversation_id: conversationId,
    sender_type: file.sender_type as Message['sender_type'],
    content_type: file.kind,
    content_text: (file.kind === 'document' ? file.name : file.caption) ?? undefined,
    media_url: file.media_url,
    media_type: file.media_type ?? undefined,
    status: 'sent',
    created_at: file.created_at,
  } as Message;
}

/** The viewer's items, oldest first as in the thread (the list is newest first). */
export function filesGallery(files: readonly ChatFile[], conversationId: string): MediaGalleryItem[] {
  return files.flatMap((file) => (file.kind === 'image' || file.kind === 'video' ? [{
    messageId: file.message_id,
    url: file.media_url,
    kind: file.kind,
    caption: file.caption ?? undefined,
    createdAt: file.created_at,
    fromCustomer: file.sender_type === 'customer',
    message: fileMessage(file, conversationId),
  }] : [])).reverse();
}

/** Codes only a forward answers with, as keys under ChatTools.forward. */
const FORWARD_CODES: Record<string, string> = {
  not_found: 'gone',
  message_not_forwardable: 'refusal.unsupported',
  file_not_stored: 'refusal.file_not_stored',
  forward_target_unsupported: 'targetUnsupported',
};

/** Why a forward was refused: a sticker's own reason (Inbox.extras.refused), a key under ChatTools.forward, a reason of the failure catalogue, or the server's own words. */
export function forwardRefusedBy(body: unknown, status: number): { extras: ExtrasRefusal } | { key: string } | { reason: string } | { words: string } | null {
  const { code } = (body ?? {}) as { code?: unknown };
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(FORWARD_CODES, code)) return { key: FORWARD_CODES[code] };
  const extras = extrasRefusalOf(body);
  if (extras) return { extras };
  const fields = sendFailureFields(body, status);
  const reason = messageFailureReason({ status: 'failed', ...fields }, 'whatsapp');
  if (reason && reason.id !== 'no_code' && reason.id !== 'unlisted_code') return { reason: reason.id };
  return fields.error_title ? { words: fields.error_title } : null;
}
