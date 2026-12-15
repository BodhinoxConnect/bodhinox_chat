'use client';

// Pinned chats: a member's own short list of chats kept at the front of the
// inbox's avatar strip. Stored per member on the server (owner decision D1):
// GET /api/inbox/pins lists them, PUT/DELETE /api/conversations/{id}/pin
// toggles one. Every pin list on the page shares one store and updates
// together; a change shows at once and is undone if the server refuses it.

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { CONVERSATION_SELECT, normalizeConversation } from '@/lib/inbox/conversations';
import { inScope, type InboxScope } from '@/lib/inbox/inbox-scope';
import type { Conversation } from '@/types';

/** The most chats one member can pin (the server's PIN_LIMIT in src/lib/inbox/pins.ts). */
export const PIN_LIMIT = 10;

export type PinResult = 'ok' | 'limit' | 'error';

/** The list after pinning (to the front) or unpinning one chat; null when the limit is reached. */
export function togglePin(ids: string[], conversationId: string, pin: boolean): string[] | null {
  const id = conversationId.toLowerCase();
  const rest = ids.filter((x) => x !== id);
  if (!pin) return rest;
  if (rest.length >= PIN_LIMIT) return null;
  return [id, ...rest];
}

/** The ids from a GET /api/inbox/pins body, newest pin first; anything malformed is dropped. */
export function parsePinsResponse(body: unknown): string[] {
  const pins = (body as { pins?: unknown } | null)?.pins;
  if (!Array.isArray(pins)) return [];
  const ids = pins
    .map((pin) => (pin as { conversation_id?: unknown } | null)?.conversation_id)
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.toLowerCase());
  return [...new Set(ids)];
}

const EMPTY: string[] = [];
const listeners = new Set<() => void>();
/** One store for the signed-in member in the open workspace. */
let store: { key: string; ids: string[]; loading: Promise<void> | null } | null = null;

const notify = () => listeners.forEach((listener) => listener());

function setIds(key: string, ids: string[]) {
  if (store?.key !== key) return;
  store = { ...store, ids };
  notify();
}

/** Reads the member's pins from the server into the shared store (a read in flight is joined unless `fresh`). */
export function loadPins(key: string, fresh = false): Promise<void> {
  if (!store || store.key !== key) store = { key, ids: EMPTY, loading: null };
  if (store.loading && !fresh) return store.loading;
  const loading = authFetch('/api/inbox/pins', { cache: 'no-store' })
    .then(async (res) => (res.ok ? parsePinsResponse(await res.json().catch(() => null)) : null))
    .catch(() => null)
    .then((ids) => {
      if (store?.key === key && store.loading === loading) store = { ...store, loading: null };
      if (ids) setIds(key, ids);
    });
  store = { ...store, loading };
  return loading;
}

/** The shared store's ids for `key` (empty before the first read). */
export function pinsSnapshot(key: string | null): string[] {
  return key && store?.key === key ? store.ids : EMPTY;
}

/** Pins or unpins: shows at once, then undone if the server refuses ('limit' past PIN_LIMIT). */
export async function changePin(key: string, conversationId: string, pin: boolean): Promise<PinResult> {
  if (store?.key !== key) return 'error';
  const before = store.ids;
  const next = togglePin(before, conversationId, pin);
  if (!next) return 'limit';
  setIds(key, next);
  const res = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/pin`, {
    method: pin ? 'PUT' : 'DELETE',
  }).catch(() => null);
  if (res?.ok) return 'ok';
  const body = (await res?.json().catch(() => null)) as { error?: string; code?: string } | null;
  // Undo, then read what the server holds (another device may have changed it meanwhile).
  setIds(key, before);
  void loadPins(key, true);
  return res?.status === 409 || body?.error === 'pin_limit' || body?.code === 'pin_limit' ? 'limit' : 'error';
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test hook: forget the shared store. */
export function resetPinnedChatsForTests() {
  store = null;
  listeners.clear();
}

/** The store key of a signed-in member in a workspace. */
export const pinsKey = (accountId: string, userId: string) => `${accountId}:${userId}`;

/** The member's pinned chat ids (newest first) and a setter; empty until signed in. */
export function usePinnedChats(accountId: string | null | undefined, userId: string | null | undefined) {
  const key = accountId && userId ? pinsKey(accountId, userId) : null;
  const ids = useSyncExternalStore(subscribe, () => pinsSnapshot(key), () => EMPTY);

  useEffect(() => {
    if (!key) return;
    void loadPins(key);
    // Pins made on another device or tab show when the member comes back to this one.
    const onFocus = () => void loadPins(key, true);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [key]);

  const setPinned = useCallback(
    (conversationId: string, pin: boolean): Promise<PinResult> => (key ? changePin(key, conversationId, pin) : Promise.resolve('error')),
    [key]
  );
  return { ids, setPinned };
}

/**
 * The pinned chats in pin order, taken from the loaded list where possible; a pinned chat
 * outside the loaded page (older, or past the first page) is read on its own so it still
 * shows. Chats outside this inbox's channel scope are left out.
 */
export function usePinnedConversations(ids: string[], loaded: Conversation[], scope: InboxScope): Conversation[] {
  const [extra, setExtra] = useState<ReadonlyMap<string, Conversation>>(() => new Map());
  const loadedIds = new Set(loaded.map((c) => c.id.toLowerCase()));
  const missingKey = ids.filter((id) => !loadedIds.has(id) && !extra.has(id)).join(',');

  useEffect(() => {
    if (!missingKey) return;
    let cancelled = false;
    void createClient()
      .from('conversations')
      .select(CONVERSATION_SELECT)
      .in('id', missingKey.split(','))
      .then(({ data }) => {
        if (cancelled || !Array.isArray(data) || data.length === 0) return;
        setExtra((prev) => {
          const next = new Map(prev);
          for (const row of data) {
            const conversation = normalizeConversation(row);
            next.set(conversation.id.toLowerCase(), conversation);
          }
          return next;
        });
      });
    return () => {
      cancelled = true;
    };
  }, [missingKey]);

  const byId = new Map(loaded.map((c) => [c.id.toLowerCase(), c]));
  return ids
    .map((id) => byId.get(id) ?? extra.get(id))
    .filter((c): c is Conversation => !!c && inScope(scope, c));
}
