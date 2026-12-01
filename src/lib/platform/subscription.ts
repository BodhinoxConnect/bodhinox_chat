// Manual subscription control from the platform console. Server only.
//
// crm_platform_set_subscription validates (plan exists, status allowed, dates,
// offline payment), writes account_subscriptions and both audit rows in one
// call. Entitlements and limits read that row on every request
// (src/lib/billing/entitlements.ts getEntitlements), so a change applies at
// once. When it switches the plan whose limits apply, the workspace is brought
// within the new limits by the existing downgrade archive (never deletes),
// exactly as a provider-reported plan change does (switchesPlanLimits).
//
// With automatic billing: a workspace without a provider subscription keeps
// what is set here; the sweep only moves it on when a date set here runs out
// (trial or paid-until -> grace -> suspended). A workspace with a provider
// subscription may be changed too, but the provider's next event or the
// sweep's fetch re-applies the provider's state; provider ids are never
// written here. A paid checkout by the workspace replaces a manual row.

import { z } from 'zod';
import { enforcePlanLimits } from '@/lib/billing/downgrade';
import { switchesPlanLimits } from '@/lib/billing/lifecycle';
import { SUBSCRIPTION_STATUSES, type PlatformAdmin } from '@/types/platform';
import { platformSetSubscription, type SubscriptionSnapshot } from './db';

const isoDateTime = z.iso.datetime({ offset: true });

/** PUT /api/platform/tenants/:id/subscription body. Unknown keys are refused. */
export const subscriptionChangeSchema = z.strictObject({
  plan: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  status: z.enum(SUBSCRIPTION_STATUSES),
  trialEndsAt: isoDateTime.nullable(),
  currentPeriodEnd: isoDateTime.nullable(),
  reason: z.string().trim().min(3).max(500),
  payment: z.strictObject({
    amountMinor: z.number().int().positive().max(100_000_000_000),
    currency: z.string().regex(/^[A-Z]{3}$/),
    paidAt: isoDateTime,
    reference: z.string().trim().max(200).nullable(),
  }).nullable(),
});
export type SubscriptionChange = z.infer<typeof subscriptionChangeSchema>;

/** The parsed body, or null when it is not exactly the expected shape. */
export function parseSubscriptionChange(body: unknown): SubscriptionChange | null {
  const parsed = subscriptionChangeSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export interface SubscriptionChangeResult {
  changed: boolean;
  after: SubscriptionSnapshot | null;
  /** Items archived to fit the new plan's limits; null when the limits did not switch or the archive step failed. */
  archived: number | null;
  /** The archive step failed (the gates still enforce the new limits on additions). */
  archiveFailed: boolean;
}

const limitsRow = (s: SubscriptionSnapshot | null) => (s ? { planId: s.plan_id, status: s.status } : null);

export async function changeSubscription(admin: PlatformAdmin, accountId: string, change: SubscriptionChange): Promise<SubscriptionChangeResult> {
  const result = await platformSetSubscription({
    accountId, adminEmail: admin.email, reason: change.reason, plan: change.plan, status: change.status,
    trialEndsAt: change.trialEndsAt ? new Date(change.trialEndsAt) : null,
    currentPeriodEnd: change.currentPeriodEnd ? new Date(change.currentPeriodEnd) : null,
    payment: change.payment ? { amountMinor: change.payment.amountMinor, currency: change.payment.currency,
      paidAt: new Date(change.payment.paidAt), reference: change.payment.reference || null } : null,
  });
  const after = limitsRow(result.after);
  if (!result.changed || !after || !switchesPlanLimits(limitsRow(result.before), after))
    return { changed: result.changed, after: result.after, archived: null, archiveFailed: false };
  try {
    const applied = await enforcePlanLimits(accountId);
    return { changed: true, after: result.after, archived: Object.values(applied).reduce((n, r) => n + r.archived, 0), archiveFailed: false };
  } catch (error) {
    console.error('Plan limits after a manual subscription change failed', error instanceof Error ? error.name : 'unknown');
    return { changed: true, after: result.after, archived: null, archiveFailed: true };
  }
}
