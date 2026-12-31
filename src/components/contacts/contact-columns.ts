'use client';

// The contacts table's optional columns and which of them the member shows.
// The choice is the member's own, saved on the server (GET/PUT /api/account/preferences/contacts-columns),
// so it follows them to every device; every column reads a field GET /api/contacts/bulk/view already returns.
// The same answer says whether the contact table tools (A07) are on: only then is the last sort remembered in this browser.
// Likewise whether contacts can be archived (152) and many put into a sequence at once (172).
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { authFetch } from '@/lib/auth/client';
import {
  CONTACT_COLUMNS,
  DEFAULT_CONTACT_COLUMNS,
  storedContactColumns,
  type ContactColumn,
} from '@/lib/contacts/column-ids';
import type { ContactSort } from '@/lib/contacts/bulk';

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

const notify = () => listeners.forEach((listener) => listener());

function publish(next: ReadonlySet<ContactColumn>) {
  current = next;
  notify();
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

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage blocked: the page keeps what it shows.
  }
}

export interface ContactOrder {
  key: ContactSort;
  dir: 'asc' | 'desc';
}
export const CONTACT_SORT_KEYS: readonly ContactSort[] = ['name', 'city', 'owner', 'seen', 'created'];
const DEFAULT_ORDER: ContactOrder = { key: 'created', dir: 'desc' };
const ORDER_KEY = 'contacts.sort.v1';

/** The remembered sort read back; null when there is none or it is unreadable. */
export function storedContactOrder(raw: string | null): ContactOrder | null {
  try {
    const { key, dir } = JSON.parse(raw ?? 'null') as ContactOrder;
    return CONTACT_SORT_KEYS.includes(key) && (dir === 'asc' || dir === 'desc') ? { key, dir } : null;
  } catch {
    return null;
  }
}

/** CONTACT_TOOLS_ENABLED as the server says it; null until it has answered. */
let tools: boolean | null = null;
/** The sort the table starts with; null: the newest contacts first. */
let firstOrder: ContactOrder | null = null;

function learnTools(on: boolean) {
  const stored = on ? storedContactOrder(readStored(ORDER_KEY)) : null;
  // The same order stays the same object, so the table is not read twice.
  if (stored?.key !== firstOrder?.key || stored?.dir !== firstOrder?.dir) firstOrder = stored;
  tools = on;
  notify();
}
export const currentContactTools = () => tools;

/** CONTACT_ARCHIVE_ENABLED and CONTACT_BULK_SEQUENCE_ENABLED, as the server says them; false until it has answered. */
let archive = false;
let bulkSequence = false;
export const currentContactArchive = () => archive;
export const currentContactBulkSequence = () => bulkSequence;
export const currentContactOrder = () => firstOrder;
/** Whether the table may be read: with a sort in this browser it waits for the switch, so the rows never change their order on screen. */
export const contactOrderReady = () => tools !== null || readStored(ORDER_KEY) === null;

/** Remembers the member's own choice in this browser, never while the switch is off. */
export function rememberContactOrder(order: ContactOrder) {
  if (tools === false) return;
  firstOrder = order;
  store(ORDER_KEY, JSON.stringify(order));
  notify();
}

/** The switch as the server said it; null until then. */
export const useContactToolsState = (): boolean | null => useSyncExternalStore(subscribe, currentContactTools, () => null);
/** Whether the contact table tools (saved views, the remembered sort, managing tags) are on. */
export const useContactTools = (): boolean => useContactToolsState() === true;

/** Whether contacts can be archived and restored. A page without the contact table asks first (askContactTools). */
export const useContactArchive = (): boolean => useSyncExternalStore(subscribe, currentContactArchive, () => false);
/** Whether many contacts can be put into a sequence at once. */
export const useContactBulkSequence = (): boolean => useSyncExternalStore(subscribe, currentContactBulkSequence, () => false);

let asking: Promise<void> | null = null;
/** The switch for a page without the contact table: asked once, unless the table has already learned it. */
export async function askContactTools(): Promise<boolean> {
  if (tools === null) await (asking ??= loadContactColumns());
  return tools === true;
}

/** The table's sort. `pick` is the member's own choice and is remembered; `show` is a saved view's (null: back to the remembered one). */
export function useContactOrder() {
  const first = useSyncExternalStore(subscribe, currentContactOrder, () => null);
  const ready = useSyncExternalStore(subscribe, contactOrderReady, () => false);
  const [shown, show] = useState<ContactOrder | null>(null);
  const pick = useCallback((order: ContactOrder) => {
    show(order);
    rememberContactOrder(order);
  }, []);
  return { sort: shown ?? first ?? DEFAULT_ORDER, ready, pick, show };
}

/** Reads the member's saved choice (each time the table mounts: the workspace may have changed). */
export async function loadContactColumns() {
  const started = ++generation;
  try {
    const res = await authFetch(ENDPOINT);
    const body = res.ok ? ((await res.json()) as { columns?: unknown; contact_tools?: unknown; contact_archive?: unknown; contact_bulk_sequence?: unknown }) : null;
    if (body) {
      archive = body.contact_archive === true;
      bulkSequence = body.contact_bulk_sequence === true;
      learnTools(body.contact_tools === true);
    }
    if (body && started === generation) publish(visibleContactColumns(body.columns));
  } catch {
    // Unreadable: the table keeps the columns it shows.
  }
  if (tools === null) learnTools(false);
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
  tools = null;
  archive = false;
  bulkSequence = false;
  asking = null;
  firstOrder = null;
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

const readLayout = () => readStored(LAYOUT_KEY);

/** Table (every detail in columns) or list with the open contact beside it; remembered in this browser. Table until the member picks. */
export function useContactsLayout(): [ContactsLayout, (layout: ContactsLayout) => void] {
  const raw = useSyncExternalStore(subscribe, readLayout, () => null);
  const layout: ContactsLayout = raw === 'list' ? 'list' : 'table';
  const choose = useCallback((next: ContactsLayout) => {
    store(LAYOUT_KEY, next);
    notify();
  }, []);
  return [layout, choose];
}
