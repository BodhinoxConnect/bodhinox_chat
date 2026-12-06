'use client';

import { useSyncExternalStore } from 'react';

/**
 * The app header's empty middle (desktop only): one page at a time can put a
 * compact tool there with createPortal(…, useHeaderSlot()). The inbox puts its
 * open-windows strip there.
 */

let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

function setSlot(element: HTMLElement | null) {
  if (slot === element) return;
  slot = element;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Inbox routes (all inboxes and each channel's) get the slot. */
export function hasHeaderSlot(pathname: string): boolean {
  return /^\/((whatsapp|instagram)\/)?inbox(\/|$)/.test(pathname);
}

/** The slot element; rendered by the header. Hidden below lg, where the phone header has no room. */
export function HeaderSlot() {
  return <div ref={setSlot} data-header-slot className="hidden h-full min-w-0 flex-1 items-center justify-center lg:flex" />;
}

/** The mounted slot element, or null when the header shows none (other pages, or before mount). */
export function useHeaderSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => slot, () => null);
}

/*
 * The header's actions slot: the automation lists put their search and New button at the
 * header's right (desktop), with the section tabs moved left beside the title, so the
 * page has one bar of chrome above its filters instead of two.
 */
let actions: HTMLElement | null = null;
const actionListeners = new Set<() => void>();

function setActions(element: HTMLElement | null) {
  if (actions === element) return;
  actions = element;
  actionListeners.forEach((listener) => listener());
}

function subscribeActions(listener: () => void) {
  actionListeners.add(listener);
  return () => {
    actionListeners.delete(listener);
  };
}

/** The automation lists (all automations, sequences, rules) get the actions slot. */
export function hasHeaderActions(pathname: string): boolean {
  return /^\/automation(\/(sequences|rules|keywords))?\/?$/.test(pathname);
}

/** The actions slot element; rendered by the header from lg, where the page portals into it. */
export function HeaderActions() {
  return <div ref={setActions} data-header-actions className="hidden items-center gap-2 lg:flex" />;
}

/** The mounted actions slot, or null when the header shows none. */
export function useHeaderActions(): HTMLElement | null {
  return useSyncExternalStore(subscribeActions, () => actions, () => null);
}
