'use client';

// The contacts table's optional columns and which of them the member shows.
// The choice is the member's own, saved on the server (GET/PUT /api/account/preferences/contacts-columns),
// so it follows them to every device; every column reads a field GET /api/contacts/bulk/view already returns.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { authFetch } from '@/lib/auth/client';
import {
  CONTACT_COLUMNS,
  DEFAULT_CONTACT_COLUMNS,
  storedContactColumns,
  type ContactColumn,
} from '@/lib/contacts/column-ids';

export { CONTACT_COLUMNS, DEFAULT_CONTACT_COLUMNS, type ContactColumn };

const ENDPOINT = '/api/account/preferences/contacts-columns';

/** The saved choice read back; the defaults when never chosen or unreadable. */
export function visibleContactColumns(stored: unknown): ReadonlySet<ContactColumn> {
  return new Set(storedContactColumns(stored) ?? DEFAULT_CONTACT_COLUMNS);
}

/** The choice after one column is turned on or off, in table order. */
export function toggleContactColumn(visible: ReadonlySet<ContactColumn>, column: ContactColumn, on: boolean): ContactColumn[] {
  return CONTACT_COLUMNS.filter((c) => (c === column ? on : visible.has(c)));
}

const DEFAULTS: ReadonlySet<ContactColumn> = new Set(DEFAULT_CONTACT_COLUMNS);
// Shared by every table on the page. Each change bumps `generation`, so a read that
// started before a change (or before a newer read) never overwrites it.
let current: ReadonlySet<ContactColumn> = DEFAULTS;
let generation = 0;
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<ContactColumn>) {
  current = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The columns shown now. */
export const currentContactColumns = () => current;
const serverRead = () => DEFAULTS;

/** Reads the member's saved choice (each time the table mounts: the workspace may have changed). */
export async function loadContactColumns() {
  const started = ++generation;
  try {
    const res = await authFetch(ENDPOINT);
    const body = res.ok ? ((await res.json()) as { columns?: unknown }) : null;
    if (body && started === generation) publish(visibleContactColumns(body.columns));
  } catch {
    // Unreadable: the table keeps the columns it shows.
  }
}

/**
 * Turns one column on or off: shown at once, then saved. Resolves false (after putting the previous
 * columns back) when the server refused it.
 */
export async function saveContactColumn(column: ContactColumn, on: boolean): Promise<boolean> {
  const started = ++generation;
  const before = current;
  const next = toggleContactColumn(before, column, on);
  publish(new Set(next));
  try {
    const res = await authFetch(ENDPOINT, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ columns: next }),
    });
    if (!res.ok) throw new Error('save failed');
    const body = (await res.json().catch(() => null)) as { columns?: unknown } | null;
    if (body && started === generation) publish(visibleContactColumns(body.columns));
    return true;
  } catch {
    if (started === generation) publish(before);
    return false;
  }
}

/** Test hook: back to the defaults with no readers. */
export function resetContactColumnsForTest() {
  current = DEFAULTS;
  generation = 0;
  listeners.clear();
}

/**
 * The visible columns and a toggle that saves the member's choice. The toggle shows the change at once
 * and resolves false (after putting the previous columns back) when the server refused it.
 */
export function useContactColumns(): [ReadonlySet<ContactColumn>, (column: ContactColumn, on: boolean) => Promise<boolean>] {
  const visible = useSyncExternalStore(subscribe, currentContactColumns, serverRead);
  useEffect(() => {
    void loadContactColumns();
  }, []);
  const toggle = useCallback((column: ContactColumn, on: boolean) => saveContactColumn(column, on), []);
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
