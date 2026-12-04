// Per-workspace entitlement overrides from the platform console. Server only.
//
// crm_platform_set_entitlement_overrides validates the keys against crm_plan_feature_keys() /
// crm_plan_limit_keys(), the values, the reason and the end date, replaces the whole set and writes
// both audit rows in one call. getEntitlements reads the override on every request, so a change
// applies at once. The view below is computed by the same merge the gates use (entitlementsFromTerms),
// from the raw inputs crm_platform_entitlements returns. When an effective limit changes, the
// workspace is brought within its limits by the existing downgrade archive (never deletes; a raised
// limit restores archived items), as a manual subscription change does.

import { z } from 'zod';
import { enforcePlanLimits } from '@/lib/billing/downgrade';
import { addonExtras, entitlementsFromTerms, FEATURES, LIMITS, type EntitlementOverride, type PlanTerms } from '@/lib/billing/entitlements';
import type { PlatformAdmin, PlatformEntitlements, PlatformEntitlementsChange } from '@/types/platform';
import { platformEntitlements, platformSetEntitlementOverrides, type EntitlementsSnapshot } from './db';

// Key membership is checked in SQL against crm_plan_feature_keys() / crm_plan_limit_keys().
const key = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const maxKeys = (record: Record<string, unknown>) => Object.keys(record).length <= 100;

/** PUT /api/platform/tenants/:id/entitlements body. Unknown keys are refused. */
export const entitlementOverridesSchema = z.strictObject({
  features: z.record(key, z.boolean()).refine(maxKeys),
  limits: z.record(key, z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable()).refine(maxKeys),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  reason: z.string().trim().min(3).max(500),
});
export type EntitlementOverridesChange = z.infer<typeof entitlementOverridesSchema>;

/** The parsed body, or null when it is not exactly the expected shape. */
export function parseEntitlementOverrides(body: unknown): EntitlementOverridesChange | null {
  const parsed = entitlementOverridesSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** The console view of one workspace's plan, override and usage. */
export function entitlementsView(s: EntitlementsSnapshot, now = Date.now()): PlatformEntitlements {
  const terms: PlanTerms = { planId: s.plan.id, planName: s.plan.name, versionId: null, version: s.plan.version,
    features: s.plan.features ?? {}, limits: s.plan.limits ?? {} };
  const stored = s.override;
  const effective = entitlementsFromTerms(terms, s.addons, stored as EntitlementOverride | null, now);
  const extra = addonExtras(s.addons);
  return {
    plan: { id: s.plan.id, name: s.plan.name, version: s.plan.version ?? null },
    features: FEATURES.map((f) => ({
      key: f,
      plan: terms.features[f] === true,
      override: typeof stored?.features?.[f] === 'boolean' ? (stored.features[f] as boolean) : null,
      effective: effective.features[f],
    })),
    limits: LIMITS.map((k) => {
      const value = terms.limits[k];
      const used = s.usage?.[k];
      const limitOverride = stored?.limits && Object.hasOwn(stored.limits, k) ? stored.limits[k] : undefined;
      return {
        key: k,
        plan: typeof value === 'number' && Number.isFinite(value) ? value : null,
        addon: extra[k] ?? 0,
        ...(limitOverride === null || typeof limitOverride === 'number' ? { override: limitOverride } : {}),
        effective: effective.limits[k],
        used: used == null ? null : Number(used),
      };
    }),
    override: stored ? { reason: stored.reason, setByEmail: stored.set_by_email, updatedAt: new Date(stored.updated_at).toISOString(),
      expiresAt: stored.expires_at ? new Date(stored.expires_at).toISOString() : null } : null,
  };
}

/** null for an unknown workspace. */
export async function getWorkspaceEntitlements(accountId: string): Promise<PlatformEntitlements | null> {
  const snapshot = await platformEntitlements(accountId);
  return snapshot ? entitlementsView(snapshot) : null;
}

const effectiveLimits = (view: PlatformEntitlements) => JSON.stringify(view.limits.map((l) => [l.key, l.effective]));

export async function setWorkspaceEntitlements(admin: PlatformAdmin, accountId: string, change: EntitlementOverridesChange):
  Promise<PlatformEntitlementsChange | null> {
  const before = await getWorkspaceEntitlements(accountId);
  if (!before) return null;
  await platformSetEntitlementOverrides({ accountId, features: change.features, limits: change.limits,
    expiresAt: change.expiresAt ? new Date(change.expiresAt) : null, adminEmail: admin.email, reason: change.reason });
  const after = (await getWorkspaceEntitlements(accountId))!;
  if (effectiveLimits(before) === effectiveLimits(after)) return { ...after, archived: null, archiveFailed: false };
  try {
    const applied = await enforcePlanLimits(accountId);
    const archived = Object.values(applied).reduce((n, r) => n + r.archived, 0);
    return { ...((await getWorkspaceEntitlements(accountId)) ?? after), archived, archiveFailed: false };
  } catch (error) {
    console.error('Plan limits after an entitlement override failed', error instanceof Error ? error.name : 'unknown');
    return { ...after, archived: null, archiveFailed: true };
  }
}
