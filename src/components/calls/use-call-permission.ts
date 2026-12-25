'use client';

// v2.0-c the call permission of the open chat. One small cache per page: the Call button, the contact panel and the
// thread's lines share one GET /api/calls/permissions?conversation_id=. Read again when a chat is opened, on window
// focus, after the member's own actions, and every 20 s while a request of the last 24 hours is waiting for its reply. Does nothing while the
// build switch is off or for other channels; a 403 or 404 stops it for that chat.
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { authFetch } from '@/lib/auth/client';
import { callingOutboundPublicEnabled } from '@/lib/whatsapp/calling/flag';
import type { ConversationCallState } from '@/lib/whatsapp/calling/permissions';

export type CallPermissionState = ConversationCallState & { ice_servers?: RTCIceServer[] };

const PENDING_POLL_MS = 20_000;
const PENDING_POLL_FOR_MS = 24 * 60 * 60 * 1000;

interface Entry {
  state: CallPermissionState | null;
  off: boolean;
  loading: Promise<void> | null;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createCallPermissionStore(fetcher: (url: string, init?: RequestInit) => Promise<Response>) {
  const entries = new Map<string, Entry>();

  function entryOf(id: string): Entry {
    let entry = entries.get(id);
    if (!entry) entries.set(id, entry = { state: null, off: false, loading: null, listeners: new Set(), timer: null });
    return entry;
  }

  function set(id: string, state: CallPermissionState | null): void {
    const entry = entryOf(id);
    entry.state = state;
    if (entry.timer) clearTimeout(entry.timer);
    const asked = state?.last_request_at;
    const waiting = state?.status === 'pending' && (!asked || Date.now() - Date.parse(asked) < PENDING_POLL_FOR_MS);
    entry.timer = waiting && entry.listeners.size
      ? setTimeout(() => { void load(id); }, PENDING_POLL_MS) : null;
    for (const listener of entry.listeners) listener();
  }

  function load(id: string): Promise<void> {
    const entry = entryOf(id);
    if (entry.off) return Promise.resolve();
    entry.loading ??= (async () => {
      try {
        const response = await fetcher(`/api/calls/permissions?conversation_id=${encodeURIComponent(id)}`, { cache: 'no-store' });
        if (response.status === 403 || response.status === 404) {
          entry.off = true;
          set(id, null);
        } else if (response.ok) {
          set(id, await response.json() as CallPermissionState);
        }
      } catch {
        // An extra: a failed read keeps what is shown.
      } finally {
        entry.loading = null;
      }
    })();
    return entry.loading;
  }

  return {
    get: (id: string): CallPermissionState | null => entries.get(id)?.state ?? null,
    set,
    load,
    subscribe(id: string, listener: () => void): () => void {
      const entry = entryOf(id);
      entry.listeners.add(listener);
      if (entry.listeners.size === 1) {
        // Opened (again): a chat that had no access is asked once more.
        entry.off = false;
        void load(id);
      }
      return () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size && entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      };
    },
  };
}

const store = createCallPermissionStore((url, init) => authFetch(url, init));
const noop = () => {};

export interface CallPermission {
  state: CallPermissionState | null;
  refresh: () => Promise<void>;
  set: (state: CallPermissionState) => void;
}

export function useCallPermission(conversationId: string | null | undefined, channel: string | null | undefined): CallPermission {
  const id = callingOutboundPublicEnabled() && channel === 'whatsapp' && conversationId ? conversationId : null;
  const subscribe = useCallback((listener: () => void) => (id ? store.subscribe(id, listener) : noop), [id]);
  const state = useSyncExternalStore(subscribe, () => (id ? store.get(id) : null), () => null);
  useEffect(() => {
    if (!id) return;
    const onFocus = () => { void store.load(id); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [id]);
  const refresh = useCallback(() => (id ? store.load(id) : Promise.resolve()), [id]);
  const set = useCallback((next: CallPermissionState) => { if (id) store.set(id, next); }, [id]);
  return { state, refresh, set };
}
