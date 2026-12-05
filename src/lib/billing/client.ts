'use client';

// Browser view of the workspace plan, for upgrade badges. The server
// enforces every feature and limit; this only explains a disabled control.

import { useEffect, useRef, useState } from 'react';
import { authFetch } from '@/lib/auth/client';
import { useAuth } from '@/hooks/use-auth';
import type { Entitlements } from './entitlements';
import type { Feature, LimitKey, PlanTermsView } from './entitlements-catalogue';

export type PlanView = Entitlements & { usage: Record<string, number> };

// One request per workspace per page load; a failed request is retried on the next mount.
const cache = new Map<string, Promise<PlanView | null>>();
const listeners = new Set<() => void>();

/**
 * Forgets the cached plan and makes every mounted usePlanState read it again,
 * e.g. after an add-on purchase or a cancellation that took effect at once.
 */
export function invalidatePlan(): void {
  cache.clear();
  for (const listener of listeners) listener();
}

export function loadPlan(accountId: string): Promise<PlanView | null> {
  let pending = cache.get(accountId);
  if (!pending) {
    pending = authFetch('/api/account/plan', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<PlanView>) : null))
      .catch(() => null)
      .then((plan) => {
        if (!plan) cache.delete(accountId);
        return plan;
      });
    cache.set(accountId, pending);
  }
  return pending;
}

/** `plan` is undefined while loading and null when it could not be read (controls then stay enabled). */
export function usePlanState(): { plan: PlanView | null | undefined; reload: () => void } {
  const { accountId } = useAuth();
  const [state, setState] = useState<{ accountId: string | null; plan: PlanView | null | undefined }>({ accountId: null, plan: undefined });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const listener = () => setAttempt((n) => n + 1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    loadPlan(accountId).then((plan) => live && setState({ accountId, plan }));
    return () => { live = false; };
  }, [accountId, attempt]);
  return {
    // A plan loaded for another workspace is never shown after switching.
    plan: state.accountId === accountId ? state.plan : undefined,
    reload: () => setAttempt((n) => n + 1),
  };
}

export function usePlan(): PlanView | null {
  return usePlanState().plan ?? null;
}

/** False only when the plan is known and lacks the feature. */
export function planAllows(plan: PlanView | null, feature: Feature): boolean {
  return plan === null || plan.features[feature];
}

/** What a capped limit uses against its cap; null while loading, when unreadable and when unlimited. */
export function limitUsage(plan: PlanView | null | undefined, key: LimitKey): { used: number; limit: number } | null {
  const limit = plan?.limits[key];
  if (!plan || limit === null || limit === undefined) return null;
  return { used: plan.usage[key] ?? 0, limit };
}

/**
 * limitUsage for a settings list; when the number of items it shows changes
 * (one connected or removed), the plan is read again so the line follows.
 */
export function useLimitUsage(key: LimitKey, listed: number): { used: number; limit: number } | null {
  const { plan } = usePlanState();
  const seen = useRef<number | null>(null);
  useEffect(() => {
    if (seen.current !== null && seen.current !== listed) invalidatePlan();
    seen.current = listed;
  }, [listed]);
  return limitUsage(plan, key);
}

// The live plan rows (priced plans, catalogue order), as the plan picker reads them. One request per page load.
let catalogue: Promise<PlanTermsView[] | null> | null = null;

function loadCatalogue(): Promise<PlanTermsView[] | null> {
  if (!catalogue) {
    catalogue = authFetch('/api/billing/prices', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<{ plans?: PlanTermsView[] }>) : null))
      .then((body) => (Array.isArray(body?.plans) ? body.plans : null))
      .catch(() => null)
      .then((plans) => {
        if (!plans) catalogue = null;
        return plans;
      });
  }
  return catalogue;
}

/** The lowest plan, in catalogue order, whose features include `feature`; null when none (or unknown). */
export function lowestPlanWith(plans: readonly PlanTermsView[] | null | undefined, feature: Feature): string | null {
  return plans?.find((plan) => plan.features[feature] === true)?.id ?? null;
}

/** The plan id that first includes `feature`, from the live plan rows; null while loading or unknown. */
export function useLowestPlanWith(feature: Feature): string | null {
  const [plans, setPlans] = useState<PlanTermsView[] | null>(null);
  useEffect(() => {
    let live = true;
    void loadCatalogue().then((rows) => { if (live) setPlans(rows); });
    return () => { live = false; };
  }, []);
  return lowestPlanWith(plans, feature);
}
