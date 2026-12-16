"use client";

// Khaga Support's shared state, used by the sidebar's Support row (support-button.tsx) and the
// panel (khaga-support.tsx). enabled stays null until the first /api/support call answers: the row
// only shows once the server says Khaga Support is on for this workspace (KHAGA_SUPPORT_ENABLED).
// The panel publishes the unread reply count and the saved page-note count for the row's badge.
// thread asks the panel to open one conversation (a support_update notification links to
// ?support=<conversation id>; SupportLinkOpener in khaga-support.tsx reads it). tick asks the panel to
// read the unread count again (refreshSupport: the /support page marked a thread seen).

import { useSyncExternalStore } from "react";

export interface SupportState {
  enabled: boolean | null;
  open: boolean;
  unread: number;
  drafts: number;
  annotating: boolean;
  thread: string | null;
  tick: number;
}

const INITIAL: SupportState = { enabled: null, open: false, unread: 0, drafts: 0, annotating: false, thread: null, tick: 0 };
let state: SupportState = INITIAL;
const listeners = new Set<() => void>();

export function setSupport(patch: Partial<SupportState>) {
  const next = { ...state, ...patch };
  if ((Object.keys(next) as (keyof SupportState)[]).every((k) => next[k] === state[k])) return;
  state = next;
  listeners.forEach((fn) => fn());
}

export const toggleSupport = () => setSupport({ open: !state.open });

/** Opens the panel on one conversation (from a support_update notification). */
export const openSupportThread = (id: string) => setSupport({ open: true, thread: id });

/** Reads the Support row's unread count again (after the /support page marked a thread seen). */
export const refreshSupport = () => setSupport({ tick: state.tick + 1 });

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useSupport(): SupportState {
  return useSyncExternalStore(subscribe, () => state, () => INITIAL);
}
