"use client";

// Khaga Support's open state, shared by the round Khaga button in the sidebar (support-button.tsx)
// and the panel itself (khaga-support.tsx). annotating is set while the member pins notes.
// The panel publishes the unread reply count and the pinned note count so the button can show a dot.

import { useSyncExternalStore } from "react";

export interface SupportState {
  open: boolean;
  unread: number;
  notes: number;
  annotating: boolean;
}

const INITIAL: SupportState = { open: false, unread: 0, notes: 0, annotating: false };
let state: SupportState = INITIAL;
const listeners = new Set<() => void>();

export function setSupport(patch: Partial<SupportState>) {
  const next = { ...state, ...patch };
  if (next.open === state.open && next.unread === state.unread && next.notes === state.notes && next.annotating === state.annotating) return;
  state = next;
  listeners.forEach((fn) => fn());
}

export const toggleSupport = () => setSupport({ open: !state.open });

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useSupport(): SupportState {
  return useSyncExternalStore(subscribe, () => state, () => INITIAL);
}
