"use client";

// Khaga Support's shared state, used by the sidebar's Support row (support-button.tsx) and the
// panel (khaga-support.tsx). enabled stays null until the first /api/support call answers: the row
// only shows once the server says Khaga Support is on for this workspace (KHAGA_SUPPORT_ENABLED).
// The panel publishes the unread reply count and the saved page-note count for the row's badge.

import { useSyncExternalStore } from "react";

export interface SupportState {
  enabled: boolean | null;
  open: boolean;
  unread: number;
  drafts: number;
  annotating: boolean;
}

const INITIAL: SupportState = { enabled: null, open: false, unread: 0, drafts: 0, annotating: false };
let state: SupportState = INITIAL;
const listeners = new Set<() => void>();

export function setSupport(patch: Partial<SupportState>) {
  const next = { ...state, ...patch };
  if ((Object.keys(next) as (keyof SupportState)[]).every((k) => next[k] === state[k])) return;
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
