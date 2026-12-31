'use client';

// A01 (242): the chats this member muted, one copy per tab for the chat list, the open chat and the tab's own alerts
// (use-browser-notifications.ts). A change shows at once, is put back when the server refuses it, and is told to the
// member's other tabs. Nothing is kept in the browser.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { fetchMuted, putMute, savesInOrder } from './chat-tools-api';

/** Older than this, an alert reads the list again first: the member may have muted a chat on another device. */
export const MUTED_FRESH_MS = 60_000;
/** The longest an alert waits for that. */
const ALERT_WAIT_MS = 3_000;
const TABS = 'bodhinox-muted-chats';

let store: { key: string; ids: ReadonlySet<string>; at: number | null } | null = null;
let inflight: { key: string; done: Promise<void> } | null = null;
// Counts the member's own changes: a list read before one of them would undo it.
let changes = 0;
let tabs: BroadcastChannel | null = null;
const listeners = new Set<() => void>();

function publish(key: string, ids: ReadonlySet<string>, at: number | null) {
  if (store && store.key !== key) return;
  store = { key, ids, at };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function listenToTabs() {
  if (tabs || typeof window === 'undefined' || !window.BroadcastChannel) return;
  tabs = new window.BroadcastChannel(TABS);
  tabs.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!store || data !== store.key) return;
    // A read already on its way may be older than this change: it then asks once more.
    changes += 1;
    void loadMuted(store.key);
  };
}

async function read(key: string): Promise<void> {
  try {
    for (let before = -1; before !== changes && store?.key === key;) {
      before = changes;
      const ids = await fetchMuted();
      if (before === changes) publish(key, new Set(ids), Date.now());
    }
  } catch {
    // The next read tries again.
  }
}

/** Reads the list again. A failed read keeps what is known; it never rejects. */
export function loadMuted(key: string): Promise<void> {
  listenToTabs();
  if (store?.key !== key) store = { key, ids: new Set(), at: null };
  if (inflight?.key === key) return inflight.done;
  const mine = {
    key,
    done: read(key).finally(() => {
      if (inflight === mine) inflight = null;
    }),
  };
  inflight = mine;
  return mine.done;
}

const inOrder = savesInOrder();
/** Chats with changes still being saved: how many, and what the server last held. */
const saving = new Map<string, { left: number; saved: boolean }>();

/** Mutes or unmutes at once, then saves it, one change of a chat after the other. False when the server refused it. */
export async function setMuted(key: string, id: string, on: boolean): Promise<boolean> {
  const apply = (muted: boolean) => {
    const ids = new Set(store?.key === key ? store.ids : []);
    if (muted) ids.add(id);
    else ids.delete(id);
    publish(key, ids, store?.at ?? null);
  };
  const chat = saving.get(id) ?? { left: 0, saved: store?.key === key && store.ids.has(id) };
  chat.left += 1;
  saving.set(id, chat);
  changes += 1;
  apply(on);
  try {
    await inOrder(id, () => putMute(id, on));
    chat.saved = on;
    tabs?.postMessage(key);
    return true;
  } catch {
    return false;
  } finally {
    changes += 1;
    chat.left -= 1;
    // The last change shows what the server holds: a refused one goes back, and a list read meanwhile does not count.
    if (chat.left === 0) {
      saving.delete(id);
      apply(chat.saved);
    }
  }
}

/** Whether an alert for this chat is held back: at once while the list is fresh, else after reading it again. */
export function mutedNow(key: string, id: string): boolean | Promise<boolean> {
  const known = () => store?.key === key && store.ids.has(id);
  if (store?.key === key && store.at !== null && Date.now() - store.at < MUTED_FRESH_MS) return known();
  return Promise.race([loadMuted(key), new Promise<void>((resolve) => setTimeout(resolve, ALERT_WAIT_MS))]).then(known);
}

/** Test hook: forget the store. */
export function resetMutedForTest() {
  store = null;
  inflight = null;
  saving.clear();
  listeners.clear();
}

/** The store key of the signed-in member; null while the chat tools are off, and for a custom role without chats. */
export function useMutedKey(): string | null {
  const { accountId, user, access } = useAuth();
  const { data } = useWorkspaceChannels();
  if (access?.levels.chats === null) return null;
  return data?.chatTools === true && accountId && user?.id ? `${accountId}:${user.id}` : null;
}

const NONE: ReadonlySet<string> = new Set();

/** The muted chats and a setter; read again with each `resyncToken`. Empty while the chat tools are off. */
export function useMutedChats(resyncToken: number) {
  const key = useMutedKey();
  const ids = useSyncExternalStore(subscribe, () => (key && store?.key === key ? store.ids : NONE), () => NONE);
  useEffect(() => {
    if (key) void loadMuted(key);
  }, [key, resyncToken]);
  const set = useCallback((id: string, on: boolean) => (key ? setMuted(key, id, on) : Promise.resolve(false)), [key]);
  /** After a bulk change, which the server made. */
  const reload = useCallback(() => {
    if (!key) return;
    changes += 1;
    void loadMuted(key).then(() => tabs?.postMessage(key));
  }, [key]);
  return { key, ids, set, reload };
}
