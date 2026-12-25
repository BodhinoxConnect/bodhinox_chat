// Usage warnings at 80% and 100% of a FINITE plan limit: one usage_notices row
// per (workspace, limit, IST month, threshold), inserted ON CONFLICT DO NOTHING,
// and only when the row is new a 'billing' notification to owners/admins plus
// the existing billing.email job (recordBillingNotice). Unlimited keys never
// emit anything, so no existing workspace is notified.
//
// Metered keys (AI messages, AI tokens) are checked when usage settles; count
// keys emit the 80% notice when a gate allows an addition that reaches it, and
// the 100% notice when a gate refuses. Notices carry the limit name
// and numbers only. usage_notices is written by the worker role only.
//
// v1.3-e, while USAGE_ALERT_SETTINGS_ENABLED is on: a workspace that removed the 80% level gets no 80% notice
// here, and the in-app rows go to the people it chose (the billing email does not change). Its other levels
// fire from the sweep only (usage-alerts.ts).

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { voiceLimitHidden } from '@/lib/webchat/plan-keys';
import { recordBillingNotice } from './billing-notify';
import { getEntitlements } from './entitlements';
import { USAGE_NOTICE_THRESHOLDS, type LimitKey } from './entitlements-catalogue';
import type { BillingNotice } from './lifecycle';
import { readUsageAlertConfig, usageAlertRecipients } from './usage-alert-settings';
import { aiCreditLimitQuarters, aiCreditState, usagePeriod } from './usage';

export type NoticeThreshold = (typeof USAGE_NOTICE_THRESHOLDS)[number];

/** The thresholds `used` has reached for a finite `limit` (none for an unlimited one). */
export function reachedThresholds(used: number, limit: number | null): NoticeThreshold[] {
  if (limit === null || !Number.isFinite(used)) return [];
  if (limit <= 0) return [...USAGE_NOTICE_THRESHOLDS];
  return USAGE_NOTICE_THRESHOLDS.filter((t) => used * 100 >= limit * t);
}

/** The billing notice kind for a threshold (Billing.notices.usage_warning / usage_reached). */
const noticeFor = (threshold: NoticeThreshold): BillingNotice => (threshold >= 100 ? 'usage_reached' : 'usage_warning');

/**
 * Inside the caller's WORKER tenant transaction: records each threshold `used`
 * has reached, once per IST month, and notifies once for the highest new row
 * (reaching 100% at once does not also send the 80% warning). Returns the
 * thresholds that were new.
 */
export async function recordUsageNotices(tx: TenantTransaction, accountId: string, input: {
  key: LimitKey; used: number; limit: number | null; planName: string; at?: Date;
  /** Record only these thresholds (a count gate that allowed an addition records 80% only). */
  only?: readonly NoticeThreshold[];
}): Promise<NoticeThreshold[]> {
  // A voice limit is only gated after voice_agent was checked, so the switch alone decides here.
  if (voiceLimitHidden(input.key, true)) return [];
  const reached = reachedThresholds(input.used, input.limit).filter((t) => !input.only || input.only.includes(t));
  if (!reached.length || input.limit === null) return [];
  const config = await readUsageAlertConfig(tx, accountId);
  const period = usagePeriod(input.at);
  const label = getT('Settings.plan.limits')(input.key);
  const fresh: NoticeThreshold[] = [];
  for (const threshold of reached) {
    if (!config.thresholds.includes(threshold)) continue;
    const inserted = await tx.$executeRaw`INSERT INTO usage_notices(account_id, limit_key, period, threshold, limit_value, used_value)
      VALUES (${accountId}::uuid, ${input.key}, ${period}, ${threshold}, ${input.limit}, ${Math.max(0, Math.floor(input.used))})
      ON CONFLICT (account_id, limit_key, period, threshold) DO NOTHING`;
    if (inserted) fresh.push(threshold);
  }
  const top = fresh.at(-1);
  if (top !== undefined) {
    const values = {
      plan: input.planName,
      number: `${label}: ${Math.floor(input.used).toLocaleString('en')}/${input.limit.toLocaleString('en')}`,
    };
    const dedupeKey = `usage:${input.key}:${period}:${top}`;
    if (config.recipients)
      await recordBillingNotice(tx, accountId, noticeFor(top), dedupeKey, values, await usageAlertRecipients(tx, accountId, config.recipients));
    else await recordBillingNotice(tx, accountId, noticeFor(top), dedupeKey, values);
  }
  return fresh;
}

/**
 * A count gate let an addition through: when usage now reaches 80% (but not 100%: that notice
 * stays with a refusal) of the finite limit, records the 80% notice once per limit and IST month,
 * in its own worker transaction. Below 80% nothing is queried. Never throws.
 */
export async function notifyLimitWarning(accountId: string, key: LimitKey, use: { used: number; limit: number; planName: string }): Promise<void> {
  // A small limit (1 number, 3 seats) has no meaningful 80% mark: connecting the first item would warn at once.
  if (use.limit < 5 || !reachedThresholds(use.used, use.limit).includes(80)) return;
  try {
    await withTenant({ accountId, role: 'owner' }, (tx) => recordUsageNotices(tx, accountId, { ...use, key, only: [80] }), getWorkerPrisma());
  } catch (error) {
    console.error('[billing] usage notice failed', { key, error: error instanceof Error ? error.name : 'unknown' });
  }
}

/**
 * A gate refused `key`: records the 100% notice in its own worker transaction
 * (the refused one rolls back). Never throws: a refusal must reach the member
 * whatever happens to the notice.
 */
export async function notifyLimitRefused(accountId: string, key: LimitKey): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const e = await getEntitlements(tx, accountId);
      let limit = e.limits[key];
      if (limit === null) return;
      // AI credits: the plan's credits plus unspent pack credits (in whole credits).
      if (key === 'ai_messages') limit = Math.floor(aiCreditLimitQuarters(limit, await aiCreditState(tx, accountId)) / 4);
      await recordUsageNotices(tx, accountId, { key, used: limit, limit, planName: e.planName });
    }, getWorkerPrisma());
  } catch (error) {
    console.error('[billing] usage notice failed', { key, error: error instanceof Error ? error.name : 'unknown' });
  }
}
