'use client';

import { useSyncExternalStore } from 'react';
import { authFetch } from '@/lib/auth/client';

// A member's own "Away" switch, saved on their presence row in this workspace (GET/PUT
// /api/presence/away), so every device shows it and automatic assignment, which only picks members
// who are online, passes them by. The server also keeps status 'away' on every heartbeat while it
// is on (touch_presence), so another tab or device can never flip it back.
const AWAY_URL = '/api/presence/away';
const EVENT = 'wacrm:presence-manual-change';

let away = false;
let loading: Promise<void> | null = null;

function set(next: boolean): void {
  if (next === away) return;
  away = next;
  window.dispatchEvent(new Event(EVENT));
}

/** Reads the server value (on first use, and when the tab comes back: another device may have changed it). */
export function refreshManualAway(): Promise<void> {
  loading ??= (async () => {
    try {
      const response = await authFetch(AWAY_URL, { cache: 'no-store' });
      if (response.ok) {
        const body = (await response.json()) as { away?: unknown };
        if (typeof body.away === 'boolean') set(body.away);
      }
    } catch {
      // Offline or signed out: keep the last known value.
    } finally {
      loading = null;
    }
  })();
  return loading;
}

export function isManualAway(): boolean {
  return away;
}

/** Saves the switch for the signed-in member. Shows the new value at once; a refused save puts the old one back. */
export async function setManualAway(next: boolean): Promise<boolean> {
  const before = away;
  set(next);
  try {
    const response = await authFetch(AWAY_URL, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ away: next }),
    });
    if (!response.ok) throw new Error('Away switch not saved');
    const body = (await response.json()) as { away?: unknown };
    if (typeof body.away === 'boolean') set(body.away);
    return true;
  } catch {
    set(before);
    return false;
  }
}

let subscribers = 0;
const onVisible = () => {
  if (document.visibilityState === 'visible') void refreshManualAway();
};

function subscribe(onChange: () => void): () => void {
  window.addEventListener(EVENT, onChange);
  if (subscribers++ === 0) {
    void refreshManualAway();
    document.addEventListener('visibilitychange', onVisible);
  }
  return () => {
    window.removeEventListener(EVENT, onChange);
    if (--subscribers === 0) document.removeEventListener('visibilitychange', onVisible);
  };
}

/** The switch's current value; re-renders when it changes here or is reloaded from the server. */
export function useManualAway(): boolean {
  return useSyncExternalStore(subscribe, isManualAway, () => false);
}

export const MANUAL_AWAY_EVENT = EVENT;
