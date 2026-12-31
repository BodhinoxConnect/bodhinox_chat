'use client';

// "Arrange inbox" (A03, 216): how the signed-in member arranged the inbox, kept on the server
// (GET/PUT /api/account/preferences/inbox-layout), so it follows them to every device. One store per member and
// workspace, read once per page load; every part of the inbox shares it. Nothing is asked while `findTools` is off.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import { cardOrder, parseInboxLayout, type InboxLayout, type LayoutCard, type LayoutSection } from '@/lib/inbox/inbox-layout';
import type { SavedFilter } from '@/lib/inbox/saved-filters';

const ENDPOINT = '/api/account/preferences/inbox-layout';
const STANDARD: InboxLayout = { hidden_sections: [], card_order: [], start: 'default', start_view_id: null, shortcuts: false };

interface Entry {
  key: string;
  layout: InboxLayout | null;
  /** 'failed': shown as the standard inbox, and never saved over before it was read. */
  state: 'loading' | 'loaded' | 'failed';
}
let entry: Entry | null = null;
let reading: Promise<void> | null = null;
/** Bumped by every save, so a read that started before it never puts the old layout back. */
let generation = 0;
const listeners = new Set<() => void>();

function publish(next: Entry) {
  entry = next;
  listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const inboxLayoutKey = (accountId: string, userId: string) => `${accountId}:${userId}`;

/** What is known now for `key`; null before the first read, or for another member. */
export function inboxLayoutSnapshot(key: string | null): Entry | null {
  return key && entry?.key === key ? entry : null;
}

/** Reads the layout; a read in flight is joined, and a layout already read is kept unless `fresh`. */
export function loadInboxLayout(key: string, fresh = false): Promise<void> {
  if (entry?.key !== key) {
    publish({ key, layout: null, state: 'loading' });
    reading = null;
  } else if (reading) return reading;
  else if (entry.state === 'loaded' && !fresh) return Promise.resolve();
  const started = ++generation;
  const run = (async () => {
    let next: Omit<Entry, 'key'> | null = null;
    try {
      const res = await authFetch(ENDPOINT, { cache: 'no-store' });
      if (res.ok) next = { layout: parseInboxLayout(((await res.json()) as { layout?: unknown }).layout), state: 'loaded' };
    } catch {
      // Offline or unreadable: the standard inbox, or what was read before.
    }
    if (started !== generation || entry?.key !== key) return;
    reading = null;
    if (next) publish({ key, ...next });
    else if (entry.state !== 'loaded') publish({ key, layout: null, state: 'failed' });
  })();
  reading = run;
  return run;
}

/** Saves the changed parts with the rest of the layout. False when it was not saved. */
export async function saveInboxLayout(key: string, patch: Partial<InboxLayout>): Promise<boolean> {
  // The server takes the whole layout: never write over one that could not be read.
  await loadInboxLayout(key);
  if (entry?.key !== key || entry.state !== 'loaded') return false;
  const layout: InboxLayout = { ...STANDARD, ...entry.layout, ...patch };
  const started = ++generation;
  reading = null;
  try {
    const res = await authFetch(ENDPOINT, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ layout }) });
    if (!res.ok) return false;
    const saved = parseInboxLayout(((await res.json().catch(() => null)) as { layout?: unknown } | null)?.layout) ?? layout;
    if (started === generation && inboxLayoutSnapshot(key)) publish({ key, layout: saved, state: 'loaded' });
    return true;
  } catch {
    return false;
  }
}

/** Test hook: forget the store. */
export function resetInboxLayoutForTests() {
  entry = null;
  reading = null;
  generation = 0;
  listeners.clear();
}

export type InboxStart = { kind: 'all' } | { kind: 'mine' } | { kind: 'view'; view: SavedFilter };

/** What the inbox opens on; `views` are the ones this inbox offers. A chosen view that is gone counts as the default: the team default, else all chats. */
export function inboxStart(layout: InboxLayout | null, views: readonly SavedFilter[]): InboxStart {
  if (layout?.start === 'all' || layout?.start === 'mine') return { kind: layout.start };
  const chosen = layout?.start === 'view' ? views.find((view) => view.id === layout.start_view_id) : undefined;
  const view = chosen ?? views.find((one) => one.is_default);
  return view ? { kind: 'view', view } : { kind: 'all' };
}

export interface InboxLayoutState {
  /** The channel state's `findTools`: off, everything below is the standard inbox and nothing is saved. */
  on: boolean;
  /** The layout was read, or could not be (then it is the standard one). */
  ready: boolean;
  layout: InboxLayout | null;
  /** Every card of the side panel, in the member's order. */
  cards: LayoutCard[];
  hidden: ReadonlySet<LayoutSection>;
  /** Single-key shortcuts (205). */
  shortcuts: boolean;
  /** Saves only the parts given and keeps the rest. Resolves false when it was not saved; nothing changes then. */
  save: (patch: Partial<InboxLayout>) => Promise<boolean>;
  /** Reads it again (another device may have changed it). */
  refresh: () => Promise<void>;
}

export function useInboxLayout(): InboxLayoutState {
  const { accountId, user } = useAuth();
  const on = useWorkspaceChannels().data?.findTools === true;
  const key = on && accountId && user?.id ? inboxLayoutKey(accountId, user.id) : null;
  const known = useSyncExternalStore(subscribe, () => inboxLayoutSnapshot(key), () => null);
  useEffect(() => {
    if (key) void loadInboxLayout(key);
  }, [key]);
  const save = useCallback((patch: Partial<InboxLayout>) => (key ? saveInboxLayout(key, patch) : Promise.resolve(false)), [key]);
  const refresh = useCallback(() => (key ? loadInboxLayout(key, true) : Promise.resolve()), [key]);
  const layout = known?.layout ?? null;
  return useMemo(() => ({
    on,
    ready: known !== null && known.state !== 'loading',
    layout,
    cards: cardOrder(layout),
    hidden: new Set(layout?.hidden_sections),
    shortcuts: layout?.shortcuts ?? false,
    save,
    refresh,
  }), [on, known, layout, save, refresh]);
}
