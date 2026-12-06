'use client';

// Pinned chats: a member's own short list of chats kept at the front of the
// inbox's avatar strip. Saved in this browser only (per workspace and member),
// like the panel and filter choices; only conversation ids are stored, never
// names or message text. Every pin list on the page updates together.

import { useCallback, useSyncExternalStore } from 'react';

/** The most chats one member can pin. */
export const PIN_LIMIT = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const pinsKey = (accountId: string, userId: string) => `wacrm:inbox:pins:${accountId}:${userId}`;

/** The stored ids, newest pin first; junk, duplicates and anything past the limit are dropped. */
export function parsePins(raw: string | null): string[] {
  try {
    const value: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(value)) return [];
    const ids = value.filter((id): id is string => typeof id === 'string' && UUID.test(id)).map((id) => id.toLowerCase());
    return [...new Set(ids)].slice(0, PIN_LIMIT);
  } catch {
    return [];
  }
}

/** The list after pinning (to the front) or unpinning one chat; null when the limit is reached. */
export function togglePin(ids: string[], conversationId: string, pin: boolean): string[] | null {
  const id = conversationId.toLowerCase();
  const rest = ids.filter((x) => x !== id);
  if (!pin) return rest;
  if (rest.length >= PIN_LIMIT) return null;
  return [id, ...rest];
}

const listeners = new Set<() => void>();
const cache = new Map<string, { raw: string | null; ids: string[] }>();
const EMPTY: string[] = [];

function read(key: string | null): string[] {
  if (!key || typeof window === 'undefined') return EMPTY;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return EMPTY;
  }
  const hit = cache.get(key);
  if (hit && hit.raw === raw) return hit.ids;
  const ids = parsePins(raw);
  cache.set(key, { raw, ids });
  return ids;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another tab changed the pins.
  const onStorage = (event: StorageEvent) => {
    if (event.key?.startsWith('wacrm:inbox:pins:')) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The member's pinned chat ids (newest first) and a setter; empty until signed in. */
export function usePinnedChats(accountId: string | null | undefined, userId: string | null | undefined) {
  const key = accountId && userId ? pinsKey(accountId, userId) : null;
  const ids = useSyncExternalStore(subscribe, () => read(key), () => EMPTY);
  /** Pins or unpins; false when the limit is reached. */
  const setPinned = useCallback(
    (conversationId: string, pin: boolean): boolean => {
      if (!key) return false;
      const next = togglePin(read(key), conversationId, pin);
      if (!next) return false;
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        return false;
      }
      listeners.forEach((listener) => listener());
      return true;
    },
    [key]
  );
  return { ids, setPinned };
}
