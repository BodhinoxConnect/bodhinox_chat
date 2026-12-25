// Usage alerts: a periodic worker sweep that tells a workspace's owners and admins when it reaches
// 80% and 100% of a finite plan limit (docs/billing-limits.md, "Usage alerts").
//
// scheduleUsageAlerts runs on every worker tick (handlers.ts scheduleWork) and, at most once per
// SWEEP_INTERVAL_MS per process, queues one 'billing.usage_alerts' job per workspace listed by
// crm_accounts_with_finite_limits() in a single statement, deduped per workspace per window. Nothing
// is evaluated on a request path.
//
// runUsageAlerts(accountId) runs on the worker role inside that workspace's tenant scope, under a
// per-workspace advisory lock, in one transaction: it reads the entitlements (plan, add-ons and
// override) and the usage the Plan & usage page shows (currentUsage), then for each finite limit and
// threshold keeps one usage_alerts row, the dedupe record:
//   - monthly limits (MONTHLY_LIMITS): period = the IST month, so one alert per month;
//   - every other limit: period 'current'; the row is cleared when usage drops below the threshold and
//     alerts again only when it rises past it once more.
// A newly armed row notifies (createNotification, event 'usage_limit': each member's in-app, email
// digest and push preference applies; links to Plan & usage), the highest new threshold only, unless
// the write-path notice (usage-notices.ts, usage_notices) already told the workspace about this limit
// and threshold since the row was last cleared. It also records that usage_notices row, so the write
// path stays quiet for the rest of the month. Running the job twice changes nothing the second time.
//
// v1.3-e, while USAGE_ALERT_SETTINGS_ENABLED is on (usage-alert-settings.ts): the levels are the workspace's own
// (80, 90 and 100 until saved; 100 always) and so are the recipients among its owners and admins. Levels other
// than 80 and 100 live in usage_alerts only. A level below one the workspace was already told about stays quiet,
// so switching this on or adding a level never announces old news. A removed level's row is cleared.
//
// Notices carry the limit's name and the numbers only, never customer content.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { quartersToCredits } from '@/lib/ai/credits';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { voiceLimitHidden } from '@/lib/webchat/plan-keys';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { BILLING_LINK, noticeText } from './billing-notify';
import { getEntitlements } from './entitlements';
import { LIMIT_POLICY, LIMITS, MONTHLY_LIMITS, PER_USE_LIMITS, USAGE_NOTICE_THRESHOLDS, type LimitKey } from './entitlements-catalogue';
import { readUsageAlertConfig, usageAlertRecipients, usageAlertSettingsEnabled } from './usage-alert-settings';
import { aiCreditLimitQuarters, aiCreditState, currentUsage, usagePeriod, type UsageKey } from './usage';

export const USAGE_ALERTS_JOB = 'billing.usage_alerts';
/** How often each workspace with a finite limit is checked. */
export const SWEEP_INTERVAL_MS = 3 * 60 * 60_000;
/** Below this cap an 80% mark means little (1 number, 3 seats): only 100% alerts, as the write-path notice. */
export const MIN_CAP_FOR_WARNING = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let lastSchedule = Number.NEGATIVE_INFINITY;

export const usageAlertsWindow = (now: number): number => Math.floor(now / SWEEP_INTERVAL_MS);
export const usageAlertsDedupeKey = (accountId: string, now: number): string => `usage-alerts:${accountId}:${usageAlertsWindow(now)}`;

/** Queues one sweep per workspace with a finite limit, once per window. Returns how many were queued. */
export async function scheduleUsageAlerts(now: number = Date.now(), force = false): Promise<number> {
  if (!force && usageAlertsWindow(now) === usageAlertsWindow(lastSchedule)) return 0;
  lastSchedule = now;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT account_id::text AS account_id FROM crm_accounts_with_finite_limits()`;
  const entries = accounts.filter(({ account_id }) => UUID.test(account_id))
    .map(({ account_id }) => ({ tenantId: account_id, dedupeKey: usageAlertsDedupeKey(account_id, now) }));
  return enqueueTenantJobs(USAGE_ALERTS_JOB, {}, entries, 2);
}

/** Test hook. */
export function resetUsageAlertsScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

/** The thresholds `used` has reached of a finite, positive `cap`. */
export function alertThresholds(used: number, cap: number, thresholds: readonly number[] = USAGE_NOTICE_THRESHOLDS): number[] {
  if (!(cap > 0) || !Number.isFinite(used) || used <= 0) return [];
  return thresholds.filter((t) => used * 100 >= cap * t && (t >= 100 || cap >= MIN_CAP_FOR_WARNING));
}

const isMonthly = (key: LimitKey) => MONTHLY_LIMITS.includes(key);

/** "Media storage: 4.2 GB of 5 GB" style numbers for the notice body. */
export function usageNumber(key: LimitKey, used: number, cap: number): string {
  const label = getT('Settings.plan.limits')(key);
  const value = (n: number) => {
    if (!key.endsWith('_bytes')) return Math.floor(n).toLocaleString('en');
    const gb = n / 1024 ** 3;
    return gb >= 1 ? `${Number(gb.toFixed(1))} GB` : `${Number((n / 1024 ** 2).toFixed(1))} MB`;
  };
  return `${label}: ${value(used)}/${value(cap)}`;
}

interface AlertRow { limit_key: string; threshold: number; period: string; cleared_at: Date | null; notified_at: Date }

/** Finite caps (> 0) for every limit with a running total, as the Plan & usage page shows them (no hidden voice limit, and
 *  no soft one: the notices say that additions are paused, and a soft limit pauses nothing). */
async function finiteCaps(tx: TenantTransaction, accountId: string): Promise<{ caps: Map<UsageKey, number>; planName: string }> {
  const e = await getEntitlements(tx, accountId);
  const caps = new Map<UsageKey, number>();
  for (const key of LIMITS.filter((k): k is UsageKey => !(PER_USE_LIMITS as readonly LimitKey[]).includes(k))) {
    let cap = e.limits[key];
    if (cap === null || !(cap > 0) || LIMIT_POLICY[key] === 'soft' || voiceLimitHidden(key, e.features.voice_agent)) continue;
    // AI credits: the plan's credits plus unspent pack credits, in whole credits.
    if (key === 'ai_messages') cap = Math.floor(quartersToCredits(aiCreditLimitQuarters(cap, await aiCreditState(tx, accountId))));
    if (cap > 0) caps.set(key, cap);
  }
  return { caps, planName: e.planName };
}

/**
 * One workspace's sweep (job 'billing.usage_alerts'). Returns the limits it notified about, as
 * "key:threshold". Idempotent: a repeat with the same usage changes nothing and notifies nobody.
 */
export async function runUsageAlerts(accountId: string, at: Date = new Date()): Promise<string[]> {
  if (!UUID.test(accountId)) throw new Error('Invalid usage alerts job');
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`usage-alerts:${accountId}`}, 0))`;
    const config = await readUsageAlertConfig(tx, accountId);
    const custom = usageAlertSettingsEnabled();
    const month = usagePeriod(at);
    const existing = await tx.$queryRaw<AlertRow[]>`
      SELECT limit_key, threshold, period, cleared_at, notified_at FROM usage_alerts
      WHERE account_id=${accountId}::uuid AND (period='current' OR period=${month})`;
    const rowFor = (key: string, threshold: number, period: string) =>
      existing.find((r) => r.limit_key === key && Number(r.threshold) === threshold && r.period === period);

    const { caps, planName } = await finiteCaps(tx, accountId);
    const usage = caps.size ? await currentUsage(tx, accountId) : null;
    const notified: string[] = [];

    for (const [key, cap] of caps) {
      const used = Math.max(0, Math.floor(usage?.[key] ?? 0));
      const period = isMonthly(key) ? month : 'current';
      const reached = alertThresholds(used, cap, config.thresholds);
      let top: number | null = null;
      for (const threshold of config.thresholds) {
        const row = rowFor(key, threshold, period);
        if (reached.includes(threshold)) {
          const armed = row && row.cleared_at === null;
          await tx.$executeRaw`
            INSERT INTO usage_alerts(account_id, limit_key, threshold, period, limit_value, used_value, notified_at, cleared_at, checked_at)
            VALUES (${accountId}::uuid, ${key}, ${threshold}, ${period}, ${cap}, ${used}, now(), NULL, now())
            ON CONFLICT (account_id, limit_key, threshold, period) DO UPDATE SET limit_value=EXCLUDED.limit_value,
              used_value=EXCLUDED.used_value, checked_at=now(),
              notified_at=CASE WHEN usage_alerts.cleared_at IS NULL THEN usage_alerts.notified_at ELSE now() END, cleared_at=NULL`;
          if (armed) {
            // Already told about this level: a lower one is old news.
            if (custom) top = null;
            continue;
          }
          // usage_notices knows 80 and 100 only.
          if (!(USAGE_NOTICE_THRESHOLDS as readonly number[]).includes(threshold)) {
            top = threshold;
            continue;
          }
          // The write path's notice this month, since this alert last cleared, already told them.
          const since = row?.cleared_at ?? null;
          const [told] = await tx.$queryRaw<{ told: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM usage_notices WHERE account_id=${accountId}::uuid AND limit_key=${key}
              AND period=${month} AND threshold=${threshold} AND (${since}::timestamptz IS NULL OR created_at > ${since}::timestamptz)) AS told`;
          await tx.$executeRaw`INSERT INTO usage_notices(account_id, limit_key, period, threshold, limit_value, used_value)
            VALUES (${accountId}::uuid, ${key}, ${month}, ${threshold}, ${cap}, ${used})
            ON CONFLICT (account_id, limit_key, period, threshold) DO NOTHING`;
          if (!told?.told) top = threshold;
          else if (custom) top = null;
        } else if (row && row.cleared_at === null && period === 'current') {
          // Below the threshold again: the next rise alerts again.
          await tx.$executeRaw`UPDATE usage_alerts SET cleared_at=now(), used_value=${used}, limit_value=${cap}, checked_at=now()
            WHERE account_id=${accountId}::uuid AND limit_key=${key} AND threshold=${threshold} AND period='current'`;
        }
      }
      // Levels told earlier and no longer in use (removed, or the switch went off). They stay armed while usage is
      // still that high, so using the level again announces nothing twice; below it they clear like any other.
      for (const row of existing) {
        const level = Number(row.threshold);
        if (row.limit_key !== key || row.period !== period || row.cleared_at !== null || config.thresholds.includes(level)) continue;
        if (alertThresholds(used, cap, [level]).length) {
          await tx.$executeRaw`UPDATE usage_alerts SET used_value=${used}, limit_value=${cap}, checked_at=now()
            WHERE account_id=${accountId}::uuid AND limit_key=${key} AND threshold=${level} AND period=${period}`;
          if (top !== null && top < level) top = null;
        } else if (period === 'current') {
          await tx.$executeRaw`UPDATE usage_alerts SET cleared_at=now(), used_value=${used}, limit_value=${cap}, checked_at=now()
            WHERE account_id=${accountId}::uuid AND limit_key=${key} AND threshold=${level} AND period='current'`;
        }
      }
      if (top !== null) {
        await notifyUsageLimit(tx, accountId, { key, threshold: top, used, cap, planName, period }, config.recipients);
        notified.push(`${key}:${top}`);
      }
    }

    // Limits that are no longer finite (an upgrade, an override) or whose cap was removed: nothing armed stays.
    for (const row of existing) {
      if (row.cleared_at !== null || caps.has(row.limit_key as UsageKey)) continue;
      await tx.$executeRaw`UPDATE usage_alerts SET cleared_at=now(), checked_at=now()
        WHERE account_id=${accountId}::uuid AND limit_key=${row.limit_key} AND threshold=${row.threshold} AND period=${row.period}`;
    }
    return notified;
  }, getWorkerPrisma());
}

/** The in-app notification (and, by preference, email digest and push) to the workspace's owners and admins, or the chosen ones. */
async function notifyUsageLimit(tx: TenantTransaction, accountId: string,
  alert: { key: LimitKey; threshold: number; used: number; cap: number; planName: string; period: string },
  chosen: string[] | null): Promise<void> {
  const userIds = await usageAlertRecipients(tx, accountId, chosen);
  if (!userIds.length) return;
  const { title, body } = noticeText(alert.threshold >= 100 ? 'usage_reached' : 'usage_warning',
    { plan: alert.planName, number: usageNumber(alert.key, alert.used, alert.cap) });
  // Unique per arming: a 'current' alert that cleared and rose again is a new notification.
  const [{ armed }] = await tx.$queryRaw<{ armed: string }[]>`
    SELECT to_char(notified_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS') AS armed FROM usage_alerts
    WHERE account_id=${accountId}::uuid AND limit_key=${alert.key} AND threshold=${alert.threshold} AND period=${alert.period}`;
  await createNotification(tx, {
    accountId,
    userIds,
    event: 'usage_limit',
    // The warning's fixed title says 80%.
    title: alert.threshold === 80 || alert.threshold >= 100 ? title
      : getT('UsageAlerts')('notice.thresholdTitle', { percent: alert.threshold }),
    body,
    link: BILLING_LINK,
    dedupeKey: `usage-limit:${alert.key}:${alert.threshold}:${alert.period}:${armed}`,
  });
}
