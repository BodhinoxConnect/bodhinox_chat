/**
 * v1.1-e: warns owners and admins before Meta's 14-day phone-app disconnect.
 *
 * Every hour the worker looks, per workspace, for connected coexistence numbers
 * with no activity from the WhatsApp Business app for 10 to 13 days (see
 * phone-app-activity.ts for what counts) and sends one number_quality
 * notification at day 10, 12 and 13. From day 14 a number that is still connected
 * means our view is incomplete, so nothing is sent.
 *
 * Idempotence: every key carries the number, the silent period's start (the
 * anchor) and the stage, so hourly runs, retries and a second worker add nothing,
 * and new activity starts a new period.
 *
 * Off unless PHONE_APP_INACTIVITY_ALERTS_ENABLED is exactly 'true' on the worker.
 * Notices name the number's label, never its digits; nothing about the workspace,
 * the number or a recipient is logged.
 *
 * The day 12 and 13 email is the instant alert email (instant-email.ts): sent to every
 * owner and admin whatever their email choice, while INSTANT_ALERT_EMAIL_ENABLED is on
 * and the workspace emails number_quality alerts at once. Otherwise members with Email
 * on for number quality get the alert in their digest (fix-c removed the direct email).
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification } from '@/lib/inbox/notify';
import { instantEmailApplies } from '@/lib/notifications/alert-settings';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { inactiveDays, inactivityStage, PHONE_APP_DEADLINE_DAYS, PHONE_APP_WARN_DAYS, type PhoneAppStage } from './phone-app-activity';

export const PHONE_APP_INACTIVITY_JOB = 'whatsapp.phone_app_inactivity';

const LINK = '/settings?tab=whatsapp';
const DEFAULT_LABEL = 'Your WhatsApp number';
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SCHEDULE_CHECK_MS = 10 * 60 * 1000;

/** Exactly 'true' on the worker; the Settings line does not depend on it. */
export function phoneAppInactivityAlertsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PHONE_APP_INACTIVITY_ALERTS_ENABLED === 'true';
}

/** The in-app notification (English, like the other number alerts in health-sync.ts). */
export function describeInactivity(label: string, days: number): { title: string; body: string } {
  const left = PHONE_APP_DEADLINE_DAYS - days;
  return {
    title: `${label}: open the WhatsApp Business app on your phone`,
    body: `We have seen no activity from the WhatsApp Business app on ${label} for ${days} days. Meta disconnects a number when its app is not opened for ${PHONE_APP_DEADLINE_DAYS} days, so open the app on that phone within ${left} ${left === 1 ? 'day' : 'days'}. We can only see messages sent and contacts changed in the app; if you opened it recently, you can ignore this.`,
  };
}

/** One alert per number, silent period and stage. */
export function inactivityKey(configId: string, anchor: Date, stage: PhoneAppStage): string {
  return `phone-app-inactive:${configId}:${anchor.getTime()}:${stage}`;
}

let lastScheduleCheck = 0;
export function resetPhoneAppInactivityScheduleForTests(): void {
  lastScheduleCheck = 0;
}

/**
 * Queues one check per workspace with a connected number per clock hour (two
 * schedulers collide on the key). Returns 0 without a query while the switch is off.
 */
export async function schedulePhoneAppInactivity(now: number = Date.now(), force = false): Promise<number> {
  if (!phoneAppInactivityAlertsEnabled()) return 0;
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  const numbers = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT * FROM crm_whatsapp_numbers_for_health_sync()`;
  const slot = Math.floor(now / HOUR_MS);
  const queued = await enqueueTenantJobs(PHONE_APP_INACTIVITY_JOB, {},
    [...new Set(numbers.map((n) => n.account_id))].map((tenantId) => ({ tenantId, dedupeKey: `phone-app-inactive:${tenantId}:${slot}` })), 2);
  lastScheduleCheck = now;
  return queued;
}

interface SilentNumber { id: string; display_name: string | null; anchor: Date }

/**
 * The workspace's connected coexistence numbers silent for 10 to 13 days.
 * A number Meta offboarded since it was connected is left out.
 */
function silentNumbers(tx: TenantTransaction, accountId: string, now: Date): Promise<SilentNumber[]> {
  const warnFrom = new Date(now.getTime() - PHONE_APP_WARN_DAYS[0] * DAY_MS);
  const deadline = new Date(now.getTime() - PHONE_APP_DEADLINE_DAYS * DAY_MS);
  return tx.$queryRaw<SilentNumber[]>`
    SELECT w.id::text AS id, w.display_name, a.anchor
    FROM whatsapp_config w
    CROSS JOIN LATERAL (SELECT GREATEST(COALESCE(w.phone_app_last_seen_at,'-infinity'::timestamptz), w.coexistence_onboarded_at) AS anchor) a
    WHERE w.account_id=${accountId}::uuid
      AND w.status='connected' AND w.access_token<>'' AND w.coexistence_onboarded_at IS NOT NULL
      AND NOT (COALESCE(w.meta_account_event,'') IN ('PARTNER_REMOVED','ACCOUNT_OFFBOARDED') AND w.meta_account_event_at IS NOT NULL
        AND (w.connected_at IS NULL OR w.connected_at <= w.meta_account_event_at))
      AND a.anchor <= ${warnFrom}::timestamptz AND a.anchor > ${deadline}::timestamptz
    ORDER BY w.id`;
}

/** The whatsapp.phone_app_inactivity job: alerts for this workspace's silent numbers. */
export async function runPhoneAppInactivity(accountId: string, now: Date = new Date()): Promise<{ alerted: number }> {
  if (!phoneAppInactivityAlertsEnabled()) return { alerted: 0 };
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const numbers = await silentNumbers(tx, accountId, now);
    if (!numbers.length) return { alerted: 0 };
    const admins = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT user_id FROM account_memberships WHERE account_id=${accountId}::uuid AND role IN ('owner','admin') ORDER BY user_id`;
    const instant = await instantEmailApplies(tx, accountId, 'number_quality');
    let alerted = 0;
    for (const number of numbers) {
      const days = inactiveDays(number.anchor, now);
      const stage = inactivityStage(days);
      if (!stage) continue;
      const { title, body } = describeInactivity(number.display_name?.trim() || DEFAULT_LABEL, days);
      // Each admin's number_quality preference decides in-app, push and digest; an instant day 12 or 13 email goes to all of them.
      const result = await createNotification(tx, {
        accountId, userIds: admins.map(({ user_id }) => user_id), event: 'number_quality', title, body, link: LINK,
        dedupeKey: inactivityKey(number.id, number.anchor, stage), whatsappConfigId: number.id, forceEmail: instant && stage !== 10,
      });
      alerted += result.inApp.length;
    }
    return { alerted };
  }, getWorkerPrisma());
}
