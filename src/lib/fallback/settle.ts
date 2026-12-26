// v2.3-d: how a backup ends. Every change of an SMS (its send, a delivery report, the hourly sweep) calls settleFallbackStep in the transaction that
// holds the SMS row, so the step always says what the SMS says.
//
// Order of locks everywhere: the contact (lockFallbackContact), the SMS, the WhatsApp message, the backup, its steps. A delivery report of WhatsApp
// holds the message first.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { SmsReasonCode, SmsStatus } from '@/lib/sms/types';

/** Why a backup did not go. An SMS that was refused before the call gives its own reason code instead. */
export type FallbackStop =
  | 'delivered_after_all' | 'earlier_unclear' | 'not_failed' | 'code_not_allowed' | 'person_replied' | 'ordered' | 'campaign_cancelled' | 'source_gone' | 'source_stopped' | 'newer_reminder' | 'already_sent' | 'limit_reached'
  | 'marketing_limit' | 'template_missing' | 'not_promotional' | 'expired' | 'switched_off' | 'interrupted';

/** A worker transaction for one workspace, on the only role that writes these tables. */
export const fallbackTx = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** The one backup SMS: its send record, and the row in sms_messages. */
export const fallbackSmsKey = (fallbackId: string) => `fallback:${fallbackId}:sms`;

/** First in a transaction that locks the SMS of a backup: a merge and an erasure hold the contact, and then take the SMS, the message and the backup in an
 * order of their own. Locks nothing for any other SMS. The hourly sweeps go without it: a deadlock there only means the next hour. */
export const lockFallbackContact = (tx: TenantTransaction, accountId: string, smsMessageId: string) => tx.$queryRaw`SELECT 1 FROM contacts
  WHERE account_id=${accountId}::uuid AND id=(SELECT contact_id FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${smsMessageId}::uuid AND source='fallback') FOR KEY SHARE`;

/** Ends open backups without (another) attempt. An SMS that is being sent at this moment still settles its step afterwards. */
export async function stopFallbacks(tx: TenantTransaction, accountId: string, ids: string[], reason: FallbackStop | SmsReasonCode): Promise<void> {
  if (!ids.length) return;
  await tx.$executeRaw`UPDATE message_fallbacks SET state='stopped', stop_reason=${reason}, "values"=NULL, ended_at=now()
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND state IN ('armed','waiting','running')`;
  await tx.$executeRaw`UPDATE message_fallback_steps SET state='skipped', reason_code=${reason}
    WHERE account_id=${accountId}::uuid AND fallback_id = ANY(${ids}::uuid[]) AND state='queued'`;
}

/** Brings the step, and with it the backup, in line with its SMS. Nothing for any other SMS. An unclear one stays open for Needs review. */
export async function settleFallbackStep(tx: TenantTransaction, accountId: string, smsMessageId: string): Promise<void> {
  const [sms] = await tx.$queryRaw<{ status: SmsStatus; reason: SmsReasonCode | null; fallback_id: string }[]>`
    SELECT status, reason_code AS reason, source_ref::text AS fallback_id FROM sms_messages
    WHERE account_id=${accountId}::uuid AND id=${smsMessageId}::uuid AND source='fallback' AND source_ref IS NOT NULL FOR UPDATE`;
  if (!sms) return;
  await tx.$queryRaw`SELECT 1 FROM message_fallbacks WHERE account_id=${accountId}::uuid AND id=${sms.fallback_id}::uuid FOR UPDATE`;
  await tx.$executeRaw`UPDATE message_fallback_steps SET state=${sms.status}, reason_code=${sms.reason}, sms_message_id=${smsMessageId}::uuid
    WHERE account_id=${accountId}::uuid AND fallback_id=${sms.fallback_id}::uuid AND channel='sms'
      AND (state, reason_code, sms_message_id) IS DISTINCT FROM (${sms.status}::text, ${sms.reason}::text, ${smsMessageId}::uuid)`;
  if (sms.status === 'queued' || sms.status === 'unclear') return;
  // An SMS that went out although the backup was stopped meanwhile says so: 'done'.
  const state = sms.status === 'skipped' ? 'stopped' : 'done';
  await tx.$executeRaw`UPDATE message_fallbacks SET state=${state}, stop_reason=CASE WHEN ${state}='stopped' THEN COALESCE(stop_reason, ${sms.reason}, 'interrupted') END,
      "values"=NULL, ended_at=COALESCE(ended_at, now())
    WHERE account_id=${accountId}::uuid AND id=${sms.fallback_id}::uuid AND state<>${state}`;
}

/** Rows per sweep and kind. */
const SWEEP_MAX = 500;

/**
 * The hourly sweep, after settleAbandonedSms. Never sends.
 *   - an SMS whose end was not told here (an admin marked it as sent under Needs review, whose role cannot write here; a crash): the step follows it
 *   - a backup that waits or runs without a job and without an open SMS: 'interrupted'
 *   - an unclear one that is over a day old: "Send again" would send nothing any more, so its values go
 */
export async function sweepFallbacks(accountId: string): Promise<number> {
  return fallbackTx(accountId, async (tx) => {
    const behind = await tx.$queryRaw<{ id: string }[]>`SELECT m.id::text AS id FROM message_fallback_steps s
      JOIN sms_messages m ON m.account_id=s.account_id AND m.source='fallback' AND m.source_ref=s.fallback_id
      WHERE s.account_id=${accountId}::uuid AND s.state IN ('queued','unclear') AND m.status<>s.state ORDER BY m.id LIMIT ${SWEEP_MAX}`;
    for (const { id } of behind) await settleFallbackStep(tx, accountId, id);
    const lost = await tx.$queryRaw<{ id: string }[]>`SELECT f.id::text AS id FROM message_fallbacks f
      WHERE f.account_id=${accountId}::uuid AND f.state IN ('waiting','running') AND f.updated_at < now() - interval '1 hour' AND f.due_at < now() - interval '1 hour'
        AND NOT EXISTS (SELECT 1 FROM sms_messages m WHERE m.account_id=f.account_id AND m.source='fallback' AND m.source_ref=f.id)
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=f.account_id AND j.type='fallback.run' AND j.status IN ('pending','running') AND j.payload->>'fallbackId'=f.id::text)
      ORDER BY f.id LIMIT ${SWEEP_MAX} FOR UPDATE OF f`;
    await stopFallbacks(tx, accountId, lost.map((row) => row.id), 'interrupted');
    await tx.$executeRaw`UPDATE message_fallbacks SET "values"=NULL WHERE account_id=${accountId}::uuid AND state='running' AND "values" IS NOT NULL AND expires_at < now() - interval '1 hour'`;
    if (behind.length + lost.length) console.warn('[fallback] settled by the sweep', { behind: behind.length, lost: lost.length });
    return behind.length + lost.length;
  });
}
