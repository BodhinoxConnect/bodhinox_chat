// v2.3-d: how a backup ends. Every change of an SMS (its send, a delivery report, the hourly sweep) calls settleFallbackStep in the transaction that
// holds the SMS row, so the step always says what the SMS says.
//
// Order of locks everywhere: the contact (lockFallbackContact), the SMS, the WhatsApp message, the backup, its steps. A delivery report of WhatsApp
// holds the message first.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { SmsReasonCode, SmsStatus } from '@/lib/sms/types';
import { emailLane, fallbackEmailKey, queueFallbackEmail } from './email-queue';
import { emailStepOf, sendFallbackEmailEnabled, type FallbackEmailReason } from './flag';
import { readFallbackRule, type FallbackKind } from './rule';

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

/** v2.3-e: is the SMS certainly over without reaching the person, so that an email may follow? One allow list: it failed (the provider's report or its clear
 * refusal), this person cannot get one, or the workspace can send none (its key was refused, no connection, not in the plan, the template archived). sendSms
 * reads the send record before it skips, so a skipped one never went out. Accepted, unclear, or stopped for a reason that is about the message itself: no. */
const EMAIL_AFTER_SKIP: ReadonlySet<string | null> = new Set(['no_phone', 'no_consent', 'opted_out', 'daily_limit', 'key_invalid', 'not_connected', 'not_in_plan', 'template_archived'] satisfies SmsReasonCode[]);
export const emailMayFollow = (sms: { status: SmsStatus; reason: string | null }): boolean => sms.status === 'failed' || (sms.status === 'skipped' && EMAIL_AFTER_SKIP.has(sms.reason));

/** Ends open backups without (another) attempt. An SMS or email that is being sent at this moment still settles its step afterwards. One whose SMS was tried
 * before the email was stopped is 'done': it keeps its place in the campaign's maximum. */
export async function stopFallbacks(tx: TenantTransaction, accountId: string, ids: string[], reason: FallbackStop | SmsReasonCode | FallbackEmailReason): Promise<void> {
  if (!ids.length) return;
  await tx.$executeRaw`WITH ended AS (SELECT f.id, EXISTS (SELECT 1 FROM message_fallback_steps s WHERE s.account_id=f.account_id AND s.fallback_id=f.id AND s.state IN ('accepted','delivered','failed')) AS tried
      FROM message_fallbacks f WHERE f.account_id=${accountId}::uuid AND f.id = ANY(${ids}::uuid[]))
    UPDATE message_fallbacks f SET state=CASE WHEN tried THEN 'done' ELSE 'stopped' END, stop_reason=CASE WHEN NOT tried THEN ${reason} END, "values"=NULL, ended_at=now()
    FROM ended WHERE f.account_id=${accountId}::uuid AND f.id=ended.id AND f.state IN ('armed','waiting','running')`;
  await tx.$executeRaw`UPDATE message_fallback_steps SET state='skipped', reason_code=${reason}
    WHERE account_id=${accountId}::uuid AND fallback_id = ANY(${ids}::uuid[]) AND state='queued'`;
}

/**
 * v2.3-e: with an email part an SMS does not end the backup by itself. True: it stays open, for the report of an accepted SMS (until it expires) or for the
 * email, which is queued here in the transaction that ends the SMS; or its email has settled it. A step that exists is never opened again.
 */
async function goesOnByEmail(tx: TenantTransaction, accountId: string, id: string, sms: { status: SmsStatus; reason: string | null }): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ state: string; source_kind: FallbackKind; rule: unknown; reason_code: number | null; expired: boolean; email: string | null; reviewed: boolean }[]>`SELECT f.state, f.source_kind, f.rule, f.reason_code,
      COALESCE(f.expires_at <= now(), true) AS expired, (SELECT s.state FROM message_fallback_steps s WHERE s.account_id=f.account_id AND s.fallback_id=f.id AND s.channel='email') AS email,
      EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=f.account_id AND starts_with(i.idempotency_key, ${`${accountId}:${fallbackSmsKey(id)}#reviewed:`})) AS reviewed
    FROM message_fallbacks f WHERE f.account_id=${accountId}::uuid AND f.id=${id}::uuid`;
  if (!row) return false;
  if (sms.status === 'accepted' || sms.status === 'delivered') {
    // Corrected by a late report: the person has the SMS, or gets it.
    if (row.email === 'queued') await tx.$executeRaw`UPDATE message_fallback_steps SET state='skipped', reason_code='sms_sent' WHERE account_id=${accountId}::uuid AND fallback_id=${id}::uuid AND channel='email' AND state='queued'`;
    if (row.email || sms.status === 'delivered') return false;
  } else if (row.email) return true;
  const rule = readFallbackRule(row.rule);
  if (row.state !== 'running' || !rule || !emailStepOf(rule) || !sendFallbackEmailEnabled()) return false;
  if (sms.status === 'accepted') return !row.expired;
  if (!emailMayFollow(sms)) return false;
  // An earlier attempt of the SMS was unclear until an admin sent it again: the person may have that one.
  await tx.$executeRaw`INSERT INTO message_fallback_steps(account_id, fallback_id, channel, position, state, reason_code)
    VALUES(${accountId}::uuid, ${id}::uuid, 'email', 1, ${row.reviewed ? 'skipped' : 'queued'}, ${row.reviewed ? 'earlier_unclear' : null})`;
  if (row.reviewed) return false;
  await queueFallbackEmail(tx, accountId, id, { lane: emailLane(row.source_kind, rule, row.reason_code), due: new Date(), dedupe: fallbackEmailKey(id) });
  return true;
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
  if (sms.status === 'queued' || sms.status === 'unclear' || await goesOnByEmail(tx, accountId, sms.fallback_id, sms)) return;
  // An SMS that went out although the backup was stopped meanwhile says so: 'done'.
  const state = sms.status === 'skipped' ? 'stopped' : 'done';
  await tx.$executeRaw`UPDATE message_fallbacks SET state=${state}, stop_reason=CASE WHEN ${state}='stopped' THEN COALESCE(stop_reason, ${sms.reason}, 'interrupted') END,
      "values"=NULL, ended_at=COALESCE(ended_at, now())
    WHERE account_id=${accountId}::uuid AND id=${sms.fallback_id}::uuid AND state<>${state}`;
}

/** v2.3-e: how the email went, and with it the backup. One that was stopped while the call ran still says what happened. An unclear one stays open. */
export async function settleEmailStep(tx: TenantTransaction, accountId: string, id: string, state: 'accepted' | 'failed' | 'unclear', reason: FallbackEmailReason | null): Promise<void> {
  const [open] = await tx.$queryRaw<{ state: string }[]>`SELECT state FROM message_fallbacks WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!open) return;
  const changed = await tx.$executeRaw`UPDATE message_fallback_steps SET state=${state}, reason_code=${reason}, sent_at=CASE WHEN ${state === 'accepted'} THEN COALESCE(sent_at, now()) END
    WHERE account_id=${accountId}::uuid AND fallback_id=${id}::uuid AND channel='email' AND (state IN ('queued','unclear') OR (state='skipped' AND ${state !== 'failed'}))`;
  if (changed && state !== 'unclear') await tx.$executeRaw`UPDATE message_fallbacks SET state='done', stop_reason=NULL, "values"=NULL, ended_at=COALESCE(ended_at, now())
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND state<>'done'`;
}

/** Rows per sweep and kind. */
const SWEEP_MAX = 500;

/**
 * The hourly sweep, after settleAbandonedSms. Never sends.
 *   - an SMS whose end was not told here (an admin marked it as sent under Needs review, whose role cannot write here; a crash): the step follows it
 *   - a backup that waits or runs without a job and without an open SMS: 'interrupted'
 *   - one that kept waiting for the report of an accepted SMS, to send an email if it fails (v2.3-e): done when it expires
 *   - an email whose job is gone, or whose send record was settled under Needs review: by its send record
 *   - an unclear one that is over a day old: "Send again" would send nothing any more, so its values go
 */
export async function sweepFallbacks(accountId: string): Promise<number> {
  return fallbackTx(accountId, async (tx) => {
    const behind = await tx.$queryRaw<{ id: string }[]>`SELECT m.id::text AS id FROM message_fallback_steps s
      JOIN sms_messages m ON m.account_id=s.account_id AND m.source='fallback' AND m.source_ref=s.fallback_id
      WHERE s.account_id=${accountId}::uuid AND s.channel='sms' AND s.state IN ('queued','unclear') AND m.status<>s.state
      UNION SELECT s.sms_message_id::text FROM message_fallbacks f JOIN message_fallback_steps s ON s.account_id=f.account_id AND s.fallback_id=f.id AND s.channel='sms' AND s.state='accepted'
      WHERE f.account_id=${accountId}::uuid AND f.state='running' AND f.expires_at < now() AND s.sms_message_id IS NOT NULL ORDER BY id LIMIT ${SWEEP_MAX}`;
    for (const { id } of behind) await settleFallbackStep(tx, accountId, id);
    const lost = await tx.$queryRaw<{ id: string }[]>`SELECT f.id::text AS id FROM message_fallbacks f
      WHERE f.account_id=${accountId}::uuid AND f.state IN ('waiting','running') AND f.updated_at < now() - interval '1 hour' AND f.due_at < now() - interval '1 hour'
        AND NOT EXISTS (SELECT 1 FROM sms_messages m WHERE m.account_id=f.account_id AND m.source='fallback' AND m.source_ref=f.id)
        AND NOT EXISTS (SELECT 1 FROM message_fallback_steps s WHERE s.account_id=f.account_id AND s.fallback_id=f.id AND s.channel='email')
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=f.account_id AND j.type='fallback.run' AND j.status IN ('pending','running') AND j.payload->>'fallbackId'=f.id::text)
      ORDER BY f.id LIMIT ${SWEEP_MAX} FOR UPDATE OF f`;
    await stopFallbacks(tx, accountId, lost.map((row) => row.id), 'interrupted');
    const emails = await tx.$queryRaw<{ id: string; intent: string | null }[]>`SELECT s.fallback_id::text AS id, i.status AS intent FROM message_fallback_steps s
      LEFT JOIN outbound_intents i ON i.account_id=s.account_id AND i.idempotency_key=s.account_id::text || ':fallback:' || s.fallback_id::text || ':email'
      WHERE s.account_id=${accountId}::uuid AND s.channel='email' AND s.state IN ('queued','unclear') AND s.updated_at < now() - interval '1 hour'
        AND NOT (s.state='unclear' AND COALESCE(i.status IN ('dispatching','unknown'), false))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=s.account_id AND j.type='fallback.run' AND j.status IN ('pending','running') AND j.payload->>'fallbackId'=s.fallback_id::text)
      ORDER BY s.fallback_id LIMIT ${SWEEP_MAX}`;
    for (const { id, intent } of emails) {
      if (intent === 'accepted') await settleEmailStep(tx, accountId, id, 'accepted', null);
      else if (intent === 'dispatching' || intent === 'unknown') await settleEmailStep(tx, accountId, id, 'unclear', 'outcome_unknown');
      else await settleEmailStep(tx, accountId, id, 'failed', intent ? 'send_failed' : 'internal_error');
    }
    await tx.$executeRaw`UPDATE message_fallbacks SET "values"=NULL WHERE account_id=${accountId}::uuid AND state='running' AND "values" IS NOT NULL AND expires_at < now() - interval '1 hour'`;
    if (behind.length + lost.length + emails.length) console.warn('[fallback] settled by the sweep', { behind: behind.length, lost: lost.length, emails: emails.length });
    return behind.length + lost.length + emails.length;
  });
}
