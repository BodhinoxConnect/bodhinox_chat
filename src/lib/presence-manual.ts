'use client';

import { useSyncExternalStore } from 'react';

// A member's own "Away" switch, kept in this browser. While it is on, the presence
// heartbeat reports 'away' (one of the two values it already reports), so automatic
// assignment, which only picks members who are online, passes them by.
const KEY = 'wacrm:presence:manual-away';
const EVENT = 'wacrm:presence-manual-change';

export function isManualAway(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function setManualAway(away: boolean): void {
  try {
    if (away) window.localStorage.setItem(KEY, '1');
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: the switch still applies to this page until it reloads.
  }
  window.dispatchEvent(new Event(EVENT));
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) onChange();
  };
  window.addEventListener(EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** The switch's current value; re-renders when this tab or another one changes it. */
export function useManualAway(): boolean {
  return useSyncExternalStore(subscribe, isManualAway, () => false);
}

export const MANUAL_AWAY_EVENT = EVENT;
