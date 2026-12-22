'use client';

/**
 * A member's dashboards, kept in this browser under their workspace and user id (ids only, never names or tokens).
 * Storage can be full or blocked, so every read and write is guarded and the page then works from memory.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { fitCard, readDashboards } from '@/lib/analytics/explore/dashboard-ops';
import { MAX_DASHBOARDS, type Dashboard, type DashboardCard } from '@/lib/analytics/explore/dashboard';

interface Saved { current: string | null; dashboards: Dashboard[] }
interface State extends Saved { key: string; before: Saved | null; saveFailed: boolean }

// All storage access goes through load and save, so the server can replace them later.
function load(key: string): Saved {
  try {
    const raw = JSON.parse(window.localStorage.getItem(key) ?? 'null') as { v?: unknown; current?: unknown; dashboards?: unknown } | null;
    const dashboards = raw?.v === 1 ? readDashboards(raw.dashboards) : [];
    const current = dashboards.find((d) => d.id === raw?.current) ?? dashboards[0];
    return { current: current?.id ?? null, dashboards };
  } catch {
    return { current: null, dashboards: [] };
  }
}

function save(key: string, { current, dashboards }: Saved): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify({ v: 1, current, dashboards }));
    return true;
  } catch {
    return false;
  }
}

let state: State | null = null;
const listeners = new Set<() => void>();

/** The state of one key, read once and then held, so the snapshot stays the same object until something changes. */
function open(key: string): State {
  if (state?.key !== key) state = { key, ...load(key), before: null, saveFailed: false };
  return state;
}

function publish(next: State) {
  state = next;
  listeners.forEach((listener) => listener());
}

/** Saves and shows a change, keeping what was there for one undo. */
function change(key: string, next: Saved, before: Saved | null) {
  publish({ key, ...next, before, saveFailed: !save(key, next) });
}

// randomUUID is missing on plain http, such as a phone testing over the local network.
const freshId = () => crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const stamp = () => new Date().toISOString();

/** Adds a dashboard and opens it, unlocked. Null when the name is empty or there is no room. */
function add(key: string, name: string, { cards, where = [], color = null }: Pick<Dashboard, 'cards'> & Partial<Pick<Dashboard, 'where' | 'color'>>): Dashboard | null {
  const { current, dashboards } = open(key);
  if (dashboards.length >= MAX_DASHBOARDS) return null;
  const ids = new Map(cards.map((card) => [card.id, freshId()]));
  const [made] = readDashboards([{
    id: freshId(), name, color, updatedAt: stamp(),
    cards: cards.map((card) => fitCard({ ...card, id: ids.get(card.id)! })),
    // A filter that came from a click on a chart belongs to the copy of that chart.
    where: where.map((filter) => (filter.from ? { ...filter, from: ids.get(filter.from) } : filter)),
  }]);
  if (!made) return null;
  change(key, { current: made.id, dashboards: [...dashboards, made] }, { current, dashboards });
  return made;
}

/** Replaces one dashboard. A change that would not read back (an empty name) is ignored. */
function update(key: string, id: string, patch: Partial<Omit<Dashboard, 'id' | 'updatedAt'>>) {
  const { current, dashboards } = open(key);
  const found = dashboards.find((d) => d.id === id);
  if (!found) return;
  const [next] = readDashboards([{ ...found, ...patch, updatedAt: stamp() }]);
  if (!next) return;
  change(key, { current, dashboards: dashboards.map((d) => (d.id === id ? next : d)) }, { current, dashboards });
}

export function useDashboards(): {
  ready: boolean;
  dashboards: Dashboard[];
  current: Dashboard | null;
  select(id: string): void;
  create(name: string, cards: DashboardCard[]): Dashboard | null;
  rename(id: string, name: string): void;
  duplicate(id: string, name: string): void;
  remove(id: string): void;
  setCards(id: string, cards: DashboardCard[]): void;
  change(id: string, patch: Partial<Pick<Dashboard, 'where' | 'color' | 'locked'>>): void;
  /** Adds a dashboard read from a file. Null when there is no room. */
  open(dashboard: Dashboard, name: string): Dashboard | null;
  undo: (() => void) | null;
  saveFailed: boolean;
} {
  const { accountId, user } = useAuth();
  const key = accountId && user?.id ? `bodhinox.analytics.dashboards.v1:${accountId}:${user.id}` : null;

  const subscribe = useCallback((listener: () => void) => {
    // Another tab saved: read again. Unsaved work held in memory is kept instead.
    const onStorage = (event: StorageEvent) => {
      if ((event.key !== null && event.key !== key) || state?.saveFailed) return;
      state = null;
      listener();
    };
    listeners.add(listener);
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener('storage', onStorage);
      // Nobody is watching for other tabs now, so the next visit reads afresh.
      if (!listeners.size && !state?.saveFailed) state = null;
    };
  }, [key]);
  // Null on the server and during hydration, so both draw the same page.
  const snapshot = useSyncExternalStore(subscribe, () => (key ? open(key) : null), () => null);

  const dashboards = snapshot?.dashboards ?? [];
  const before = snapshot?.before;
  return {
    ready: snapshot !== null,
    dashboards,
    current: dashboards.find((d) => d.id === snapshot?.current) ?? null,
    select(id) {
      if (!key) return;
      const now = open(key);
      if (now.current === id || !now.dashboards.some((d) => d.id === id)) return;
      const next = { ...now, current: id };
      publish({ ...next, saveFailed: !save(key, next) });
    },
    create: (name, cards) => (key ? add(key, name, { cards }) : null),
    rename(id, name) {
      if (key) update(key, id, { name });
    },
    duplicate(id, name) {
      const source = key ? open(key).dashboards.find((d) => d.id === id) : null;
      if (key && source) add(key, name, source);
    },
    remove(id) {
      if (!key) return;
      const { current, dashboards: all } = open(key);
      const at = all.findIndex((d) => d.id === id);
      if (at < 0) return;
      const left = all.filter((d) => d.id !== id);
      const next = current === id ? (left[at] ?? left[at - 1])?.id ?? null : current;
      change(key, { current: next, dashboards: left }, { current, dashboards: all });
    },
    setCards(id, cards) {
      if (key) update(key, id, { cards: cards.map(fitCard) });
    },
    change(id, patch) {
      if (key) update(key, id, patch);
    },
    open: (dashboard, name) => (key ? add(key, name, dashboard) : null),
    undo: key && before ? () => change(key, before, null) : null,
    saveFailed: snapshot?.saveFailed ?? false,
  };
}
