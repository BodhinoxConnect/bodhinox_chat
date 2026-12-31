/**
 * v1.3-a: emails urgent alerts at once (the inbox.notification_instant_email job).
 *
 * createNotification marks an urgent entry `instant` and queues this job in the same transaction. The job
 * takes every fresh instant entry of the workspace, one email per member, and follows the digest's rule:
 * the mail server is checked first (no answer: nothing is claimed and the job retries), then entries are
 * claimed (sent_at) and committed before any email goes out. Only a send the server provably refused is
 * released and retried; an unclear result (a lost connection included) is marked send_unclear_at and never
 * sent again.
 *
 * The member's email choice is read again here, so an alert held by quiet hours is not emailed after they
 * switched its email off. Only a forced entry (phone-app disconnect warning, or a reminder its member wants by email, A04) ignores
 * the choice. Runs while either feature's switch is on; without the urgent alerts' own, only such reminders are in the queue.
 *
 * Entries of a member in quiet hours, or past INSTANT_EMAIL_HOURLY_CAP emails in the last hour, stay
 * unclaimed. The digest takes any instant entry older than INSTANT_FRESH_MS, so nothing is lost and nothing
 * goes out twice. Titles and links only; nothing but a member id is logged.
 */
import { Prisma } from '@prisma/client';

import { getWorkerPrisma } from '@/lib/db/prisma';
import { scheduleToolsEnabled } from '@/lib/inbox/resolve-flags';
import { withTenant } from '@/lib/db/tenant';
import { MEMBER_MASK_SQL } from '@/lib/inbox/masking-apply';
import { INSTANT_EMAIL_HOURLY_CAP, INSTANT_FRESH_MS, instantAlertEmailEnabled } from './alert-settings';
import {
  buildDigestEmails, DigestDeferredError, heldByQuietHours, isStagingRefusal, isUndelivered, withDigestMailer,
  type DigestEntry, type DigestResult, type DigestSender, type MailCheck,
} from './digest';
import { emailDigestAvailable } from './preferences';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOUR_MS = 60 * 60 * 1000;
const CLAIM_LIMIT = 500;

type Row = DigestEntry & Parameters<typeof heldByQuietHours>[0] & { sent_last_hour: number };

export async function sendInstantAlertEmails(
  accountId: string,
  options: { send?: DigestSender; check?: MailCheck; now?: Date } = {},
): Promise<DigestResult> {
  if (!UUID.test(accountId)) throw new Error('Invalid instant email account');
  const origin = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (!(instantAlertEmailEnabled() || scheduleToolsEnabled()) || !emailDigestAvailable() || !origin) return { status: 'unconfigured', claimed: 0, sent: 0, deferred: 0 };
  return withDigestMailer(options, '[notifications] instant', (send) => deliverInstant(accountId, origin, options.now ?? new Date(), send));
}

async function deliverInstant(accountId: string, origin: string, now: Date, send: DigestSender): Promise<DigestResult> {
  const tenant = { accountId, role: 'owner' as const };

  const { claimed, emails } = await withTenant(tenant, async (tx) => {
    // One claim at a time per workspace, so two jobs cannot both count the same five emails.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`instant-email:${accountId}`}, 0))`;
    const locked = await tx.$queryRaw<Row[]>`
      SELECT q.id::text AS id, q.user_id::text AS user_id, q.event, q.title, q.link, q.created_at,
        pr.email AS address, (n.read_at IS NOT NULL) AS read,
        (COALESCE(p.email, false) OR q.forced) AS wants_email,
        (m.role::text NOT IN ('owner','admin') AND ${Prisma.raw(MEMBER_MASK_SQL)}) AS mask_phones,
        mp.quiet_enabled, mp.quiet_start, mp.quiet_end, mp.quiet_time_zone, mp.quiet_allow_mentions,
        mp.language, a.default_language AS workspace_language,
        (SELECT count(DISTINCT s.instant_sent_at)::int FROM notification_email_queue s
          WHERE s.account_id=q.account_id AND s.user_id=q.user_id
            AND s.instant_sent_at > ${new Date(now.getTime() - HOUR_MS)}) AS sent_last_hour
      FROM notification_email_queue q
      JOIN accounts a ON a.id=q.account_id
      JOIN account_memberships m ON m.account_id=q.account_id AND m.user_id=q.user_id
      LEFT JOIN notifications n ON n.account_id=q.account_id AND n.id=q.notification_id
      LEFT JOIN notification_preferences p ON p.account_id=q.account_id AND p.user_id=q.user_id AND p.event=q.event
      LEFT JOIN member_preferences mp ON mp.account_id=q.account_id AND mp.user_id=q.user_id
      LEFT JOIN profiles pr ON pr.user_id=q.user_id
      WHERE q.account_id=${accountId}::uuid AND q.instant AND q.sent_at IS NULL
        AND q.created_at > ${new Date(now.getTime() - INSTANT_FRESH_MS)}
      ORDER BY q.created_at, q.id
      LIMIT ${CLAIM_LIMIT}
      FOR UPDATE OF q SKIP LOCKED`;
    const rows = locked.filter((row) => !heldByQuietHours(row, now) && row.sent_last_hour < INSTANT_EMAIL_HOURLY_CAP);
    const built = buildDigestEmails(rows, { origin, now, kind: 'instant' });
    if (rows.length)
      await tx.$executeRaw`UPDATE notification_email_queue SET sent_at=${now}
        WHERE account_id=${accountId}::uuid AND id = ANY(${rows.map((row) => row.id)}::uuid[]) AND sent_at IS NULL`;
    // Entries already read in the app, or whose email was switched off since, are claimed without an email, so they do not count towards the cap.
    const emailed = built.flatMap((email) => email.entryIds);
    if (emailed.length)
      await tx.$executeRaw`UPDATE notification_email_queue SET instant_sent_at=${now}
        WHERE account_id=${accountId}::uuid AND id = ANY(${emailed}::uuid[])`;
    return { claimed: rows.length, emails: built };
  }, getWorkerPrisma());

  const released: string[] = [];
  const unclear: string[] = [];
  let sent = 0;
  for (const email of emails) {
    try {
      await send({ to: email.to, subject: email.subject, text: email.text });
      sent++;
    } catch (error) {
      const undelivered = isUndelivered(error);
      console.error('[notifications] instant email failed', { userId: email.userId, retry: undelivered });
      if (undelivered) released.push(...email.entryIds);
      else if (!isStagingRefusal(error)) unclear.push(...email.entryIds);
    }
  }
  if (released.length || unclear.length)
    await withTenant(tenant, async (tx) => {
      // These keep instant_sent_at: they may have arrived, so they count towards the hourly cap.
      if (unclear.length)
        await tx.$executeRaw`UPDATE notification_email_queue SET send_unclear_at=${now}
          WHERE account_id=${accountId}::uuid AND id = ANY(${unclear}::uuid[]) AND sent_at=${now}`;
      if (released.length)
        await tx.$executeRaw`UPDATE notification_email_queue SET sent_at=NULL, instant_sent_at=NULL
          WHERE account_id=${accountId}::uuid AND id = ANY(${released}::uuid[]) AND sent_at=${now}`;
    }, getWorkerPrisma());
  if (released.length) throw new DigestDeferredError();
  return { status: 'done', claimed, sent, deferred: 0 };
}
