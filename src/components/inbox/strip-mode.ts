'use client';

// Who the inbox's quick-chat strip shows after the pins: the member's own choice, saved on the
// server (GET/PUT /api/account/preferences/inbox-strip), so it follows them to every device.
// One store per signed-in member and workspace; a change shows at once and is put back when the
// server refuses it. Never stored in the browser.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { authFetch } from '@/lib/auth/client';
import { DEFAULT_STRIP_MODE, storedStripMode, type StripMode } from '@/lib/inbox/window-strip';

const ENDPOINT = '/api/account/preferences/inbox-strip';

// Each change bumps `generation`, so a read that started before a change (or before a newer
// read) never overwrites it.
let store: { key: string; mode: StripMode } | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function publish(key: string, mode: StripMode) {
  if (store?.key !== key) return;
  store = { key, mode };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The mode shown now for `key` (the default before the first read, or for another member). */
export function stripModeSnapshot(key: string | null): StripMode {
  return key && store?.key === key ? store.mode : DEFAULT_STRIP_MODE;
}

/** Reads the member's saved mode (each time the strip mounts or the member or workspace changes). */
export async function loadStripMode(key: string): Promise<void> {
  if (store?.key !== key) store = { key, mode: DEFAULT_STRIP_MODE };
  const started = ++generation;
  try {
    const res = await authFetch(ENDPOINT, { cache: 'no-store' });
    const body = res.ok ? ((await res.json()) as { mode?: unknown }) : null;
    if (body && started === generation) publish(key, storedStripMode(body.mode) ?? DEFAULT_STRIP_MODE);
  } catch {
    // Unreadable: the strip keeps the mode it shows.
  }
}

/** Shows `mode` at once, then saves it. Resolves false (after putting the previous mode back) when refused. */
export async function saveStripMode(key: string, mode: StripMode): Promise<boolean> {
  if (store?.key !== key) store = { key, mode: DEFAULT_STRIP_MODE };
  const started = ++generation;
  const before = store.mode;
  publish(key, mode);
  try {
    const res = await authFetch(ENDPOINT, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    if (!res.ok) throw new Error('save failed');
    const body = (await res.json().catch(() => null)) as { mode?: unknown } | null;
    const saved = storedStripMode(body?.mode);
    if (saved && started === generation) publish(key, saved);
    return true;
  } catch {
    if (started === generation) publish(key, before);
    return false;
  }
}

/** Test hook: forget the store. */
export function resetStripModeForTest() {
  store = null;
  generation = 0;
  listeners.clear();
}

/** The store key of a signed-in member in a workspace. */
export const stripModeKey = (accountId: string, userId: string) => `${accountId}:${userId}`;

/**
 * The member's strip mode and a setter that saves it. The setter shows the change at once and
 * resolves false (after putting the previous mode back) when the server refused it.
 */
export function useStripMode(
  accountId: string | null | undefined,
  userId: string | null | undefined
): [StripMode, (mode: StripMode) => Promise<boolean>] {
  const key = accountId && userId ? stripModeKey(accountId, userId) : null;
  const mode = useSyncExternalStore(subscribe, () => stripModeSnapshot(key), () => DEFAULT_STRIP_MODE);
  useEffect(() => {
    if (key) void loadStripMode(key);
  }, [key]);
  const setMode = useCallback((next: StripMode) => (key ? saveStripMode(key, next) : Promise.resolve(false)), [key]);
  return [mode, setMode];
}
