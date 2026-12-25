'use client';

import { useSyncExternalStore } from 'react';
import { authFetch } from '@/lib/auth/client';
import { MANUAL_STATUSES, type ManualStatus } from '@/lib/presence';

// A member's own "Away" switch, saved on their presence row in this workspace (GET/PUT
// /api/presence/away), so every device shows it and automatic assignment, which only picks members
// who are online, passes them by. The server also keeps status 'away' on every heartbeat while it
// is on (touch_presence), so another tab or device can never flip it back.
//
// v3.0-d: while AGENT_STATUS_V2_ENABLED is on the switch is a status, available, busy or away, read and
// saved through /api/presence/status, which also says whether the member is on shift. That route is 404
// while the switch is off; then `available` is false and everything works through /api/presence/away.
const AWAY_URL = '/api/presence/away';
const STATUS_URL = '/api/presence/status';
const EVENT = 'wacrm:presence-manual-change';

interface ManualState { status: ManualStatus; available: boolean; onShift: boolean }
let state: ManualState = { status: 'available', available: false, onShift: true };
let loading: Promise<void> | null = null;
/** Counts saves: a read that began before one must not put the old value back. */
let saves = 0;
/** The last status the server answered with: what a refused save goes back to, never another unsaved one. */
let confirmed: ManualStatus = 'available';
/** The save `confirmed` is from: the late answer of an earlier one does not replace it. */
let confirmedBy = 0;
/** The latest refused save: when it was also the last one, the answer of an earlier save still shows. */
let refused = 0;

/** What a read says. */
function confirm(next: Partial<ManualState>): void {
  if (next.status) confirmed = next.status;
  set(next);
}

function set(next: Partial<ManualState>): void {
  const merged = { ...state, ...next };
  if (merged.status === state.status && merged.available === state.available && merged.onShift === state.onShift) return;
  state = merged;
  window.dispatchEvent(new Event(EVENT));
}

/** The status answer as store fields; nothing for a body that is not one. */
function fromStatusBody(body: { status?: unknown; on_shift?: unknown }): Partial<ManualState> {
  if (!(MANUAL_STATUSES as readonly unknown[]).includes(body.status)) return {};
  return { status: body.status as ManualStatus, available: true, onShift: body.on_shift !== false };
}

/** Reads the server value (on first use, and when the tab comes back: another device may have changed it). */
export function refreshManualAway(): Promise<void> {
  loading ??= (async () => {
    const before = saves;
    try {
      const current = await authFetch(STATUS_URL, { cache: 'no-store' });
      if (current.ok) {
        const next = fromStatusBody((await current.json()) as { status?: unknown; on_shift?: unknown });
        if (saves === before) confirm(next);
        return;
      }
      if (current.status !== 404) return;
      const response = await authFetch(AWAY_URL, { cache: 'no-store' });
      if (response.ok) {
        const body = (await response.json()) as { away?: unknown };
        if (typeof body.away === 'boolean' && saves === before)
          confirm({ status: body.away ? 'away' : 'available', available: false, onShift: true });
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
  return state.status === 'away';
}

/** Whether the server offers Busy (AGENT_STATUS_V2_ENABLED); false until the first read. */
export function isStatusV2Available(): boolean {
  return state.available;
}

async function save(next: ManualStatus, url: string, body: object, read: (answer: Record<string, unknown>) => Partial<ManualState>): Promise<boolean> {
  const mine = ++saves;
  set({ status: next });
  try {
    const response = await authFetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error('Status not saved');
    const answer = read((await response.json()) as Record<string, unknown>);
    if (saves === mine || (saves === refused && mine > confirmedBy)) set(answer);
    if (answer.status && mine > confirmedBy) {
      confirmed = answer.status;
      confirmedBy = mine;
    }
    return true;
  } catch {
    refused = Math.max(refused, mine);
    if (saves === mine) set({ status: confirmed });
    return false;
  }
}

/** Saves the signed-in member's status (v3.0-d). Shows it at once; a refused save puts the old one back. */
export function setManualStatus(next: ManualStatus): Promise<boolean> {
  return save(next, STATUS_URL, { status: next }, fromStatusBody);
}

/** Saves the Away switch for the signed-in member. Shows the new value at once; a refused save puts the old one back. */
export function setManualAway(next: boolean): Promise<boolean> {
  const status = next ? 'away' : 'available';
  if (state.available) return setManualStatus(status);
  return save(status, AWAY_URL, { away: next },
    (answer) => (typeof answer.away === 'boolean' ? { status: answer.away ? 'away' : 'available' } : {}));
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

/** The member's status; 'busy' only while the server offers it. */
export function useManualStatus(): ManualStatus {
  return useSyncExternalStore(subscribe, () => state.status, () => 'available');
}

export function useStatusV2Available(): boolean {
  return useSyncExternalStore(subscribe, isStatusV2Available, () => false);
}

/** False while the member is outside their shift (they show as offline). */
export function useOnShift(): boolean {
  return useSyncExternalStore(subscribe, () => state.onShift, () => true);
}

export const MANUAL_AWAY_EVENT = EVENT;
