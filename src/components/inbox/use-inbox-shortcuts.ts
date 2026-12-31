'use client';

// Single-key shortcuts of the inbox (A03, 205). Off until the member turns them on (shortcut-help.tsx). A key only names
// what the member wants; the inbox runs the same function as the button for it.
import { useEffect, useRef } from 'react';

export type InboxShortcut = 'resolve' | 'assign' | 'assignMe' | 'reply' | 'preview' | 'help';

/** In the order the help window lists them. */
export const SHORTCUT_KEYS: readonly { key: string; action: InboxShortcut }[] = [
  { key: 'e', action: 'resolve' },
  { key: 'a', action: 'assign' },
  { key: 'm', action: 'assignMe' },
  { key: 'r', action: 'reply' },
  { key: 'p', action: 'preview' },
  { key: '?', action: 'help' },
];

type KeyPress = Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey' | 'repeat' | 'isComposing' | 'keyCode' | 'defaultPrevented'>;

/** What a key press asks for; null for every other key, with a modifier, while a key is held or a word is composed. */
export function shortcutFor(event: KeyPress): InboxShortcut | null {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return null;
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.key === '?' || event.key === '؟') return 'help';
  if (event.shiftKey) return null;
  // Arabic, Hindi and other keyboards type their own letter: there the place of the key counts.
  const letter = /^[ -~]$/.test(event.key) ? event.key.toLowerCase() : event.key.length === 1 ? /^Key([A-Z])$/.exec(event.code)?.[1].toLowerCase() : undefined;
  return SHORTCUT_KEYS.find((one) => one.key === letter)?.action ?? null;
}

const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"]';
const OPEN_WINDOW = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** Someone is typing, or a menu or window is open. */
export function shortcutsBlocked(target: EventTarget | null, page: Pick<Document, 'querySelector'>): boolean {
  return !!(target as Element | null)?.closest?.(TYPING) || page.querySelector(OPEN_WINDOW) !== null;
}

export function useInboxShortcuts(on: boolean, actions: Record<InboxShortcut, () => void>): void {
  const latest = useRef(actions);
  useEffect(() => {
    latest.current = actions;
  });
  useEffect(() => {
    if (!on) return;
    const onKey = (event: KeyboardEvent) => {
      const action = shortcutFor(event);
      if (!action || shortcutsBlocked(event.target, document)) return;
      // The letter must not land in the box that R opens.
      event.preventDefault();
      latest.current[action]();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [on]);
}
