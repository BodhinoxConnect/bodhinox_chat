// v2.3-d: the job fallback.run (payload: the backup's id; or `failed`, a failure whose backup could not be written at once, ./trigger). It checks,
// claims the step by its unique key, and sends one SMS through the same way as a flow step or a store rule (lib/sms/automated.ts), under one key for
// ever: `fallback:<id>:sms`. So a second worker, a crash or a repeat never sends a second one: an attempt whose outcome is not known is unclear and
// waits in Needs review, whose "Send again" runs this job once more.
// With an email part (v2.3-e) the SMS that failed queues this job once more, with step 'email' (./email); without an SMS part that is the only one.
// Outside the promotional hours the job goes back in the queue; everything is checked again when it comes back.
import { UUID_RE } from '@/lib/contacts/profile';
import type { TenantTransaction } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { JobHeldError } from '@/lib/jobs/queue';
import { sendAutomatedSms, type AutomatedSmsOutcome } from '@/lib/sms/automated';
import { endWaitingSms, releaseRefusedSlot, type SmsTurn } from '@/lib/sms/send';
import type { SmsReasonCode, SmsStatus } from '@/lib/sms/types';
import { campaignStop, campaignValues } from './campaign';
import { checkFallback } from './check';
import { sendFallbackEmail } from './email';
import { smsStepOf } from './flag';
import type { FallbackValues } from './rule';
import { fallbackSmsKey, fallbackTx, lockFallbackContact, settleFallbackStep, stopFallbacks, type FallbackStop } from './settle';
import { startFailedAgain } from './trigger';

type Ready = { sourceKey: string; contactId: string; templateId: string; values: FallbackValues; expires: Date };

const smsOf = async (tx: TenantTransaction, accountId: string, id: string) => (await tx.$queryRaw<{ id: string; status: SmsStatus }[]>`
  SELECT id::text AS id, status FROM sms_messages WHERE account_id=${accountId}::uuid AND intent_key=${fallbackSmsKey(id)}`)[0];

/** The same for a change of it: the contact is locked first. */
const smsToEnd = async (tx: TenantTransaction, accountId: string, id: string) => {
  const sms = await smsOf(tx, accountId, id);
  if (sms) await lockFallbackContact(tx, accountId, sms.id);
  return sms;
};

/** Null: it ended, or there is nothing to do. */
async function claim(tx: TenantTransaction, accountId: string, id: string): Promise<Ready | { holdUntil: Date } | null> {
  const checked = await checkFallback(tx, accountId, id);
  if (!checked) return null;
  const { row, verdict } = checked;
  const sms = await smsOf(tx, accountId, id);
  // An SMS that is still open is always asked again: its send record decides first, and then sendSms asks checkFallback itself.
  const open = !!sms && (sms.status === 'queued' || sms.status === 'unclear');
  if (sms && !open) return null;
  if (!open) {
    if (verdict && 'stop' in verdict) { await stopFallbacks(tx, accountId, [id], verdict.stop); return null; }
    if (verdict) return verdict;
    const stop = row.state === 'waiting' ? await campaignStop(tx, accountId, row) : null;
    if (stop) { await stopFallbacks(tx, accountId, [id], stop); return null; }
  }
  const step = smsStepOf(row.rule);
  if (!step) return null;
  await tx.$executeRaw`INSERT INTO message_fallback_steps(account_id, fallback_id, channel) VALUES(${accountId}::uuid, ${id}::uuid, 'sms') ON CONFLICT (fallback_id, channel) DO NOTHING`;
  await tx.$executeRaw`UPDATE message_fallbacks SET state='running' WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND state='waiting'`;
  const stored = (row.values ?? { values: {}, stop_links: [], customer_values: [] }) as FallbackValues;
  return { sourceKey: row.source_key, contactId: row.contact_id, templateId: step.template_id, expires: row.expires_at,
    values: row.source_kind === 'campaign' ? await campaignValues(tx, accountId, row.contact_id, step.values) : stored };
}

/** The step says what the SMS says; without an SMS the backup ends with `reason`. */
const settle = (accountId: string, id: string, reason: FallbackStop | SmsReasonCode) => fallbackTx(accountId, async (tx) => {
  const sms = await smsToEnd(tx, accountId, id);
  if (sms) await settleFallbackStep(tx, accountId, sms.id);
  else await stopFallbacks(tx, accountId, [id], reason);
});

/** Nothing (more) is tried: an SMS that still waits ends too, unless an attempt of it is open. A place in the weekly limit that it took itself goes back. */
async function giveUp(accountId: string, id: string, stop: FallbackStop, status: 'failed' | 'skipped', reason: SmsReasonCode): Promise<void> {
  const smsId = await fallbackTx(accountId, async (tx) => {
    const sms = await smsToEnd(tx, accountId, id);
    if (!sms) { await stopFallbacks(tx, accountId, [id], stop); return null; }
    await endWaitingSms(tx, accountId, sms.id, status, reason);
    await settleFallbackStep(tx, accountId, sms.id);
    return sms.id;
  });
  if (smsId) await releaseRefusedSlot(accountId, smsId);
}

export async function handleFallbackRunJob(accountId: string, payload: Record<string, unknown>, turn: SmsTurn): Promise<void> {
  if (payload.failed) return startFailedAgain(accountId, payload.failed);
  const id = payload.fallbackId;
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new Error('Invalid fallback job');
  if (payload.step === 'email') return sendFallbackEmail(accountId, id);
  const ready = await fallbackTx(accountId, (tx) => claim(tx, accountId, id));
  // Also when the SMS had ended already and only this row was not told (a crash in between).
  if (!ready) return fallbackTx(accountId, async (tx) => { const sms = await smsToEnd(tx, accountId, id); if (sms) await settleFallbackStep(tx, accountId, sms.id); });
  if ('holdUntil' in ready) throw new JobHeldError(ready.holdUntil);

  let outcome: AutomatedSmsOutcome;
  try {
    outcome = await sendAutomatedSms({ accountId, contactId: ready.contactId, templateId: ready.templateId, source: 'fallback', sourceRef: id, key: fallbackSmsKey(id), guardKey: ready.sourceKey,
      values: ready.values.values, stopLinks: ready.values.stop_links, customerValues: ready.values.customer_values, onHold: 'drop' });
  } catch (error) {
    if (error instanceof UncertainDispatchError) await settle(accountId, id, 'interrupted');
    throw error;
  }
  if (outcome.kind === 'limit') return giveUp(accountId, id, 'marketing_limit', 'skipped', 'notice_stopped');
  if (outcome.kind !== 'waits') return settle(accountId, id, outcome.kind === 'refused' ? outcome.reason : 'interrupted');
  if (outcome.busy) {
    if (turn.attempts >= turn.maxAttempts) return giveUp(accountId, id, 'interrupted', 'failed', 'rate_limited');
    throw new Error('SMS provider busy');
  }
  if (outcome.until >= ready.expires) return giveUp(accountId, id, 'expired', 'skipped', 'waited_too_long');
  throw new JobHeldError(outcome.until);
}
