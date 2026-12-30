'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';

/**
 * V1 P3 row 10b: whether Rules are moving into Flows for this workspace
 * (GET /api/automations/rules-into-flows), shared by the tab bar and the Rules
 * page: one fetch per workspace. `enabled` false (the switch is off, still
 * loading, or the load failed) keeps today's UI exactly.
 */
export interface RulesIntoFlowsState {
  enabled: boolean;
  /** Whether the workspace has a rule; null until known. */
  hasRules: boolean | null;
  /** Backlog 73: whether a date flow may start days before the date. */
  dateDaysBefore?: boolean;
  loading: boolean;
}

const EMPTY: RulesIntoFlowsState = { enabled: false, hasRules: null, loading: true };
let entry: { accountId: string | null; state: RulesIntoFlowsState; inflight: Promise<void> | null } = { accountId: null, state: EMPTY, inflight: null };
const listeners = new Set<() => void>();

function publish(accountId: string, state: RulesIntoFlowsState) {
  if (entry.accountId !== accountId) return;
  entry = { ...entry, state };
  for (const listener of listeners) listener();
}

export function loadRulesIntoFlows(accountId: string, force = false): Promise<void> {
  if (entry.accountId !== accountId) entry = { accountId, state: EMPTY, inflight: null };
  if (entry.inflight) return entry.inflight;
  if (!force && !entry.state.loading) return Promise.resolve();
  const inflight = (async () => {
    try {
      const res = await authFetch('/api/automations/rules-into-flows', { cache: 'no-store' });
      const body = res.ok ? ((await res.json()) as { enabled?: unknown; has_rules?: unknown; date_days_before?: unknown }) : null;
      publish(accountId, {
        enabled: body?.enabled === true,
        hasRules: typeof body?.has_rules === 'boolean' ? body.has_rules : null,
        dateDaysBefore: body?.date_days_before === true,
        loading: false,
      });
    } catch {
      // Unknown: keep today's UI (the tab shows, no banner).
      publish(accountId, { enabled: false, hasRules: null, loading: false });
    } finally {
      if (entry.accountId === accountId) entry = { ...entry, inflight: null };
    }
  })();
  entry = { ...entry, inflight };
  return inflight;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useRulesIntoFlows(): RulesIntoFlowsState {
  const { accountId } = useAuth();
  const snapshot = useSyncExternalStore(subscribe, () => entry, () => entry);
  useEffect(() => {
    if (accountId) void loadRulesIntoFlows(accountId);
  }, [accountId]);
  return accountId && snapshot.accountId === accountId ? snapshot.state : EMPTY;
}

/** Whether the Rules tab is hidden: only when the switch is on and the workspace has no rule. */
export function rulesTabHidden(state: RulesIntoFlowsState): boolean {
  return state.enabled && state.hasRules === false;
}

/** Test seam: forget the shared copy. */
export function resetRulesIntoFlowsForTests() {
  entry = { accountId: null, state: EMPTY, inflight: null };
  for (const listener of listeners) listener();
}
