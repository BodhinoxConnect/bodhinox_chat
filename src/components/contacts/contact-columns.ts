'use client';

// The contacts table's optional columns and which of them the member shows.
// The choice is a per-browser display preference (localStorage), never sent
// to the server; every column reads a field GET /api/contacts/bulk/view already returns.
import { useCallback, useMemo, useSyncExternalStore } from 'react';

export const CONTACT_COLUMNS = ['channels', 'tags', 'owner', 'city', 'lastSeen', 'email', 'company', 'created'] as const;
export type ContactColumn = (typeof CONTACT_COLUMNS)[number];

/** Shown until the member picks: the table as it was before the picker. */
export const DEFAULT_CONTACT_COLUMNS: readonly ContactColumn[] = ['channels', 'tags', 'owner', 'city', 'lastSeen'];

const KEY = 'contacts.columns.v1';
const listeners = new Set<() => void>();

function read(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

/** The stored choice, keeping only known columns in table order; the defaults when unset or unreadable. */
export function parseContactColumns(raw: string | null): ReadonlySet<ContactColumn> {
  if (!raw) return new Set(DEFAULT_CONTACT_COLUMNS);
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return new Set(DEFAULT_CONTACT_COLUMNS);
    return new Set(CONTACT_COLUMNS.filter((column) => value.includes(column)));
  } catch {
    return new Set(DEFAULT_CONTACT_COLUMNS);
  }
}

/** The visible columns and a toggle that remembers the choice in this browser. */
export function useContactColumns(): [ReadonlySet<ContactColumn>, (column: ContactColumn, on: boolean) => void] {
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const visible = useMemo(() => parseContactColumns(raw), [raw]);
  const toggle = useCallback(
    (column: ContactColumn, on: boolean) => {
      const next = CONTACT_COLUMNS.filter((c) => (c === column ? on : visible.has(c)));
      try {
        window.localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // Storage blocked: the table keeps its current columns.
      }
      listeners.forEach((listener) => listener());
    },
    [visible]
  );
  return [visible, toggle];
}

export type ContactsLayout = 'table' | 'list';
const LAYOUT_KEY = 'contacts.layout.v1';

function readLayout(): string | null {
  try {
    return window.localStorage.getItem(LAYOUT_KEY);
  } catch {
    return null;
  }
}

/** Table (every detail in columns) or list with the open contact beside it; remembered in this browser. Table until the member picks. */
export function useContactsLayout(): [ContactsLayout, (layout: ContactsLayout) => void] {
  const raw = useSyncExternalStore(subscribe, readLayout, () => null);
  const layout: ContactsLayout = raw === 'list' ? 'list' : 'table';
  const choose = useCallback((next: ContactsLayout) => {
    try {
      window.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // Storage blocked: the page keeps its current layout.
    }
    listeners.forEach((listener) => listener());
  }, []);
  return [layout, choose];
}
