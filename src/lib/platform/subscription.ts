// Manual subscription control from the platform console. Server only.
//
// crm_platform_set_subscription validates (plan exists, status allowed, dates,
// offline payment), writes account_subscriptions and both audit rows in one
// call. Entitlements and limits read that row on every request
// (src/lib/billing/entitlements.ts getEntitlements), so a change applies at
// once. When it switches the plan whose limits apply (lifecycle.ts
// switchesPlanLimits), the same call queues the existing downgrade clean-up
// ('billing.enforce_plan_limits': archive what no longer fits, never delete) in
// its transaction; the worker runs it, never this request.
//
// With automatic billing: a workspace without a provider subscription keeps
// what is set here; the sweep only moves it on when a date set here runs out
// (trial or paid-until -> grace -> suspended), so an 'active' paid plan without
// a provider needs a paid-until date (400 paid_until_required). A workspace with
// a provider subscription may be changed too, but the provider's next event or
// the sweep's fetch re-applies the provider's state, so a plan or status change
// needs acknowledgeProviderSubscription: true (409 provider_subscription_live
// otherwise; the audit detail records it); provider ids are never written here.
// A paid checkout by the workspace replaces a manual row. The same offline
// payment sent twice is recorded once.

import { z } from 'zod';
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
  acknowledgeProviderSubscription: z.boolean().optional(),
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
  /** Always null now: the clean-up runs in the background (archiveQueued). Kept for older clients. */
  archived: null;
  /** Always false now (kept for older clients). */
  archiveFailed: false;
  /** The plan whose limits apply switched: items beyond them are archived (never deleted) by a job queued with the change. */
  archiveQueued: boolean;
}

export async function changeSubscription(admin: PlatformAdmin, accountId: string, change: SubscriptionChange): Promise<SubscriptionChangeResult> {
  const result = await platformSetSubscription({
    accountId, adminEmail: admin.email, reason: change.reason, plan: change.plan, status: change.status,
    trialEndsAt: change.trialEndsAt ? new Date(change.trialEndsAt) : null,
    currentPeriodEnd: change.currentPeriodEnd ? new Date(change.currentPeriodEnd) : null,
    payment: change.payment ? { amountMinor: change.payment.amountMinor, currency: change.payment.currency,
      paidAt: new Date(change.payment.paidAt), reference: change.payment.reference || null } : null,
    acknowledgeProviderSubscription: change.acknowledgeProviderSubscription === true,
  });
  return { changed: result.changed, after: result.after, archived: null, archiveFailed: false, archiveQueued: result.archiveQueued };
}
