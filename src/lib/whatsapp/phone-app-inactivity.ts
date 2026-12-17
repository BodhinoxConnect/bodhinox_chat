/**
 * v1.1-e: warns owners and admins before Meta's 14-day phone-app disconnect.
 *
 * Every hour the worker looks, per workspace, for connected coexistence numbers
 * with no activity from the WhatsApp Business app for 10 to 13 days (see
 * phone-app-activity.ts for what counts) and sends one number_quality
 * notification at day 10, 12 and 13, plus one direct email at day 12 and 13. From
 * day 14 a number that is still connected means our view is incomplete, so
 * nothing is sent.
 *
 * Idempotence: every key carries the number, the silent period's start (the
 * anchor) and the stage, so hourly runs, retries and a second worker add nothing,
 * and new activity starts a new period. The email goes through an outbound intent:
 * an unclear SMTP result is kept for review and never sent again.
 *
 * Off unless PHONE_APP_INACTIVITY_ALERTS_ENABLED is exactly 'true' on the worker.
 * Notices name the number's label, never its digits; nothing about the workspace,
 * the number or a recipient is logged.
 *
 * v1.3-a: while INSTANT_ALERT_EMAIL_ENABLED is on and the workspace emails
 * number_quality alerts at once, the day 12 and 13 email is that instant alert
 * email, sent to every owner and admin whatever their email choice, and no direct
 * email is queued. A stage gets one of the two, also when the switch or the list
 * changes in between: a queued direct email still goes and forces no instant one, and
 * after an instant one no direct email is queued. Delete sendPhoneAppInactivityEmail
 * and its job type once that switch is on in production.
 */
import { authEmailTransport } from '@/lib/auth/email';
import { groupByLocale } from '@/lib/billing/billing-notify';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getLocaleT, staffEmailLocale, workspaceEmailLocale } from '@/lib/i18n/email-locale';
import { createNotification } from '@/lib/inbox/notify';
import { instantEmailApplies } from '@/lib/notifications/alert-settings';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { inactiveDays, inactivityStage, PHONE_APP_DEADLINE_DAYS, PHONE_APP_WARN_DAYS, type PhoneAppStage } from './phone-app-activity';

export const PHONE_APP_INACTIVITY_JOB = 'whatsapp.phone_app_inactivity';
export const PHONE_APP_EMAIL_JOB = 'whatsapp.phone_app_email';

const LINK = '/settings?tab=whatsapp';
const DEFAULT_LABEL = 'Your WhatsApp number';
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SCHEDULE_CHECK_MS = 10 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/** The email job's and the outbound intent's key. */
export function inactivityEmailKey(configId: string, anchor: Date, stage: PhoneAppStage): string {
  return `phone-app-inactive-email:${configId}:${anchor.getTime()}:${stage}`;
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
 * The workspace's connected coexistence numbers (or just `configId`) silent for 10
 * to 13 days. A number Meta offboarded since it was connected is left out.
 */
function silentNumbers(tx: TenantTransaction, accountId: string, now: Date, configId: string | null = null): Promise<SilentNumber[]> {
  const warnFrom = new Date(now.getTime() - PHONE_APP_WARN_DAYS[0] * DAY_MS);
  const deadline = new Date(now.getTime() - PHONE_APP_DEADLINE_DAYS * DAY_MS);
  return tx.$queryRaw<SilentNumber[]>`
    SELECT w.id::text AS id, w.display_name, a.anchor
    FROM whatsapp_config w
    CROSS JOIN LATERAL (SELECT GREATEST(COALESCE(w.phone_app_last_seen_at,'-infinity'::timestamptz), w.coexistence_onboarded_at) AS anchor) a
    WHERE w.account_id=${accountId}::uuid AND (${configId}::uuid IS NULL OR w.id=${configId}::uuid)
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
      const alertKey = inactivityKey(number.id, number.anchor, stage);
      const emailKey = inactivityEmailKey(number.id, number.anchor, stage);
      let forceEmail = false;
      if (instant && stage !== 10) {
        const [direct] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM jobs WHERE tenant_id=${accountId}::uuid AND dedupe_key=${emailKey}`;
        forceEmail = !direct;
      }
      const { title, body } = describeInactivity(number.display_name?.trim() || DEFAULT_LABEL, days);
      // Each admin's number_quality preference decides in-app, push and digest; an instant day 12 or 13 email goes to all of them.
      const result = await createNotification(tx, {
        accountId, userIds: admins.map(({ user_id }) => user_id), event: 'number_quality', title, body, link: LINK,
        dedupeKey: alertKey, whatsappConfigId: number.id, forceEmail,
      });
      alerted += result.inApp.length;
      if (stage === 10 || instant) continue;
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
        SELECT ${PHONE_APP_EMAIL_JOB},${accountId}::uuid,
          ${JSON.stringify({ configId: number.id, stage, anchor: number.anchor.toISOString() })}::jsonb,
          ${emailKey},3
        WHERE NOT EXISTS (SELECT 1 FROM notification_email_queue
          WHERE account_id=${accountId}::uuid AND dedupe_key=${alertKey} AND instant)
        ON CONFLICT(dedupe_key) DO NOTHING`;
    }
    return { alerted };
  }, getWorkerPrisma());
}

/**
 * The whatsapp.phone_app_email job: one email per language to the owners and
 * admins. Skipped (not failed) while SMTP or APP_URL is not configured, and when
 * the number showed activity, was offboarded or was disconnected since queueing, or
 * the job runs so late that the next stage's email covers it.
 */
export async function sendPhoneAppInactivityEmail(accountId: string, payload: Record<string, unknown>, now: Date = new Date()): Promise<void> {
  const { configId, stage } = payload;
  const anchor = typeof payload.anchor === 'string' ? new Date(payload.anchor) : null;
  if (typeof configId !== 'string' || !UUID.test(configId) || (stage !== 12 && stage !== 13) || !anchor || Number.isNaN(anchor.getTime()))
    throw new Error('Invalid phone app email job');
  if (!phoneAppInactivityAlertsEnabled()) return;
  const from = process.env.AUTH_EMAIL_FROM;
  const origin = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (!process.env.SMTP_URL || !from || !origin) return;
  const days = inactiveDays(anchor, now);
  if (inactivityStage(days) !== stage) return;

  const email = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [number] = await silentNumbers(tx, accountId, now, configId);
    if (!number || number.anchor.getTime() !== anchor.getTime()) return null;
    const workspace = await workspaceEmailLocale(tx, accountId);
    const admins = await tx.$queryRaw<{ email: string | null; language: string | null; workspace_language: string | null }[]>`
      SELECT pr.email, mp.language, a.default_language AS workspace_language
      FROM account_memberships m JOIN profiles pr ON pr.user_id=m.user_id JOIN accounts a ON a.id=m.account_id
      LEFT JOIN member_preferences mp ON mp.account_id=m.account_id AND mp.user_id=m.user_id
      WHERE m.account_id=${accountId}::uuid AND m.role IN ('owner','admin') ORDER BY m.created_at LIMIT 20`;
    const rows = admins.map((a) => ({ email: a.email?.trim() ?? '', locale: staffEmailLocale(a.language, a.workspace_language) }));
    return { label: number.display_name?.trim() || DEFAULT_LABEL, groups: groupByLocale(rows, workspace), workspace };
  }, getWorkerPrisma());
  if (!email) return;

  const link = new URL(LINK, origin).toString();
  const values = { label: email.label, days, daysLeft: PHONE_APP_DEADLINE_DAYS - days };
  for (const { to, locale } of email.groups) {
    const t = getLocaleT(locale, 'whatsappNumbers.phoneAppInactivity');
    const key = inactivityEmailKey(configId, anchor, stage) + (locale === email.workspace ? '' : `:${locale}`);
    try {
      await dispatchOnce(accountId, key, async () => {
        const transport = authEmailTransport();
        try {
          await transport.sendMail({ from, to, subject: t('emailSubject', values), text: `${t('emailBody', values)}\n\n${link}\n` });
        } finally {
          transport.close();
        }
        return { sent: true };
      });
    } catch (error) {
      // Unclear or refused: the in-app alert stands; never re-sent blindly, and the other languages still go.
      if (error instanceof UncertainDispatchError) continue;
      console.error('[whatsapp] phone app inactivity email failed', { stage });
    }
  }
}
