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

/** Inbox routes (all inboxes and each channel's) get the slot; the call history page, which has no windows strip, does not. */
export function hasHeaderSlot(pathname: string): boolean {
  return /^\/((whatsapp|instagram)\/)?inbox(\/|$)/.test(pathname) && !/^\/inbox\/calls(\/|$)/.test(pathname);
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
 * The header's actions slot: the automation lists put their search and New button, and Ads its
 * Add button and more menu, at the header's right (desktop), so the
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

/** The automation lists (all automations, sequences, rules) and Ads get the actions slot. */
export function hasHeaderActions(pathname: string): boolean {
  return /^\/(automation(\/(sequences|rules|keywords))?|ads)\/?$/.test(pathname);
}

/** The actions slot element; rendered by the header from lg, where the page portals into it. */
export function HeaderActions() {
  return <div ref={setActions} data-header-actions className="hidden items-center gap-2 lg:flex" />;
}

/** The mounted actions slot, or null when the header shows none. */
export function useHeaderActions(): HTMLElement | null {
  return useSyncExternalStore(subscribeActions, () => actions, () => null);
}

/*
 * The flow editor's slot: on desktop the builder's own bar (back, name, undo, views, Set live)
 * moves into the app header, so the editor has one bar of chrome above the canvas.
 */
let editor: HTMLElement | null = null;
const editorListeners = new Set<() => void>();

function setEditor(element: HTMLElement | null) {
  if (editor === element) return;
  editor = element;
  editorListeners.forEach((listener) => listener());
}

function subscribeEditor(listener: () => void) {
  editorListeners.add(listener);
  return () => {
    editorListeners.delete(listener);
  };
}

/** The editor slot element; rendered by the header in the flow editor, from lg. */
export function EditorSlot() {
  return <div ref={setEditor} data-header-editor className="hidden h-full min-w-0 flex-1 items-center lg:flex" />;
}

/** The mounted editor slot, or null outside the flow editor. */
export function useEditorSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribeEditor, () => editor, () => null);
}
