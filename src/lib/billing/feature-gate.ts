// Plan feature checks outside an existing tenant transaction (routes, jobs, the
// public API). Inside one, call requireFeature / getEntitlements directly.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { getEntitlements, requireFeature } from './entitlements';
import type { Feature } from './entitlements-catalogue';

/** Throws PlanLimitError (402 plan_limit) when the workspace's plan lacks `feature`. */
export async function requirePlanFeature(scope: TenantContext, feature: Feature): Promise<void> {
  await withTenant(scope, (tx) => requireFeature(tx, scope.accountId, feature));
}

/** Whether the workspace's plan includes `feature`, on the worker client (jobs, API keys, silent skips). */
export async function planIncludes(accountId: string, feature: Feature): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => (await getEntitlements(tx, accountId)).features[feature] === true,
    getWorkerPrisma());
}
