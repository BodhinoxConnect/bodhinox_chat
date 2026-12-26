// v2.3-b: the one SMS of a flow step, a store-event rule or a backup (v2.3-d). The row and its sms.send job are written together, then the SMS is sent at once, so
// the caller learns of a refusal. The job (only with onHold 'queue') is the safety net: it goes on where a crash, "too many calls" or closed hours
// stopped us, and it is what "Send again" in Needs review runs. Every check of consent, hours, limit and template is sendSms's own.
//
// A row that exists already (a step or job run again after a crash) is never opened again: its state and its send record give the answer.
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { JobHeldError } from '@/lib/jobs/queue';
import { checkSendGuard, loadActiveSendGuard, releaseSendGuard } from '@/lib/send-guard/guard';
import { encrypt } from '@/lib/whatsapp/encryption';
import { SMS_SEND_ATTEMPTS, SMS_SEND_JOB, smsIntentKey, smsLaneKey } from './config';
import { smsWorkerTx } from './connection';
import { SmsRefusedError } from './errors';
import { smsStopLink } from './opt-out';
import { paceSms, smsIntervalMs } from './pacing';
import { releaseRefusedSlot, sendSms } from './send';
import type { SmsCategory, SmsProvider, SmsReasonCode, SmsStatus } from './types';

export interface AutomatedSmsInput {
  accountId: string;
  contactId: string;
  templateId: string;
  /** By template variable. */
  values: Record<string, string>;
  /** Variables that take the person's own stop link. */
  stopLinks: readonly string[];
  /** Variables whose value the customer may have chosen: checked more strictly (render.ts). */
  customerValues: readonly string[];
  source: 'flow' | 'store_rule' | 'fallback';
  /** The flow run, the store event or the backup. */
  sourceRef: string;
  /** The dispatchOnce key: one SMS per key, ever. */
  key: string;
  /** The name of its place in the weekly limit when that is not `key`: a backup uses the place of the WhatsApp message it replaces, and gives back only
   * a place it took itself, also in an earlier turn (releaseRefusedSlot). */
  guardKey?: string;
  /** What happens to an SMS that may not go now (hours, switch off, a template that waits for a test): 'queue' leaves it to its own job;
   * 'drop' makes no job: the caller asks again at that time with all its own checks, also after "too many calls". */
  onHold: 'queue' | 'drop';
}
export type AutomatedSmsOutcome =
  | { kind: 'sent' }
  /** `busy`: the provider said "too many calls"; else it is not allowed yet. */
  | { kind: 'waits'; until: Date; busy: boolean }
  | { kind: 'refused'; reason: SmsReasonCode }
  /** The person already has the week's number of marketing messages; nothing was written. */
  | { kind: 'limit' };

/** Longer than a send with its wait for a slot; after it the job takes over from a worker that died. */
const TAKE_OVER_MS = 3 * 60_000;
const TRY_AGAIN_MS = 30_000;

type Row = { id: string; status: SmsStatus; reason: SmsReasonCode | null };

/** Throws UncertainDispatchError when nobody can tell whether it went out (never sent again by itself), and any error of our own. */
export async function sendAutomatedSms(input: AutomatedSmsInput): Promise<AutomatedSmsOutcome> {
  assertLiveEffects('job');
  const { accountId, contactId, templateId, key } = input;
  const guardKey = input.guardKey ?? key;
  const readRow = async () => (await smsWorkerTx(accountId, (tx) => tx.$queryRaw<Row[]>`
    SELECT id::text AS id, status, reason_code AS reason FROM sms_messages WHERE account_id=${accountId}::uuid AND intent_key=${key}`))[0];

  const ready = await smsWorkerTx(accountId, async (tx) => {
    const [template] = await tx.$queryRaw<{ category: SmsCategory; provider: SmsProvider | null }[]>`
      SELECT category, (SELECT provider FROM sms_connections WHERE account_id=${accountId}::uuid) AS provider
      FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid`;
    if (!template) return null;
    const promotional = template.category === 'promotional';
    let reserved = false;
    if (promotional) {
      // Only the weekly limit, which SMS shares with WhatsApp marketing: sendSms holds an SMS for the quiet hours itself.
      const guard = await loadActiveSendGuard(accountId, tx);
      const verdict = await checkSendGuard({ accountId, contactId, category: 'MARKETING', key: guardKey, source: input.source === 'fallback' ? 'campaign' : input.source, tx,
        guard: guard && { ...guard, settings: { ...guard.settings, quietHoursEnabled: false } } });
      if (verdict.kind === 'skip') return 'limit' as const;
      reserved = verdict.kind === 'allow' && (input.guardKey ? verdict.taken === true : verdict.reserved);
    }
    const values: Record<string, string> = { ...input.values };
    for (const name of input.stopLinks) values[name] = await smsStopLink(tx, accountId, contactId);
    const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO sms_messages(account_id, contact_id, template_id, source, source_ref, intent_key)
      VALUES(${accountId}::uuid, ${contactId}::uuid, ${templateId}::uuid, ${input.source}, ${input.sourceRef}::uuid, ${key})
      ON CONFLICT (account_id, intent_key) DO NOTHING RETURNING id::text AS id`;
    // A kept row of a store rule ("too many calls", "Send again") takes the template its rule has now: the values are for that one. Not while an
    // attempt is open, because then the row tells about that attempt and nothing is sent.
    if (!row && input.onHold === 'drop') await tx.$executeRaw`UPDATE sms_messages SET template_id=${templateId}::uuid
      WHERE account_id=${accountId}::uuid AND intent_key=${key} AND status IN ('queued','unclear') AND template_id<>${templateId}::uuid
        AND NOT EXISTS (SELECT 1 FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`} AND status<>'failed')`;
    if (row && input.onHold === 'queue') await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts, run_at)
      VALUES(${SMS_SEND_JOB}, ${accountId}::uuid, ${JSON.stringify({ messageId: row.id, sealed: encrypt(JSON.stringify({ values, customerValues: input.customerValues })) })}::jsonb,
        ${smsIntentKey(row.id)}, ${smsLaneKey(accountId, promotional ? 'promotional' : undefined)}, ${SMS_SEND_ATTEMPTS}, now() + ${TAKE_OVER_MS}::int * interval '1 millisecond')`;
    return { ...template, values, reserved };
  });
  // Templates are archived, never deleted: only one of another workspace, or none, is missing.
  if (!ready) return { kind: 'refused', reason: 'template_archived' };
  if (ready === 'limit') return { kind: 'limit' };
  const row = await readRow();
  if (!row) throw new Error('SMS row missing');

  const ownJob = (set: { doneNow: true } | { at: Date }) => smsWorkerTx(accountId, (tx) => 'at' in set
    ? tx.$executeRaw`UPDATE jobs SET run_at=${set.at}, updated_at=now() WHERE tenant_id=${accountId}::uuid AND dedupe_key=${smsIntentKey(row.id)} AND status='pending'`
    : tx.$executeRaw`UPDATE jobs SET status='done', updated_at=now() WHERE tenant_id=${accountId}::uuid AND dedupe_key=${smsIntentKey(row.id)} AND status='pending'`);

  if (row.status === 'queued' && ready.provider) await paceSms(accountId, smsIntervalMs(ready.provider));
  let status: SmsStatus | null;
  try {
    // "Another turn is left": after "too many calls" the SMS stays queued and its job tries again.
    status = await sendSms({ accountId, messageId: row.id, values: ready.values, customerValues: input.customerValues }, { attempts: 1, maxAttempts: 2 });
  } catch (error) {
    if (error instanceof JobHeldError) {
      const until = error.until;
      if (input.onHold === 'queue') {
        await ownJob({ at: until });
        return { kind: 'waits', until, busy: false };
      }
      // With a send record, also one retired by "Send again", the row stays: without it an earlier "too many calls" reads as a final refusal, and
      // nothing would tell that an attempt may have arrived. So does its place in the limit.
      if (await smsWorkerTx(accountId, (tx) => tx.$executeRaw`DELETE FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status='queued'
        AND NOT EXISTS (SELECT 1 FROM outbound_intents WHERE account_id=${accountId}::uuid AND (idempotency_key=${`${accountId}:${key}`}
          OR starts_with(idempotency_key, ${`${accountId}:${key}#reviewed:`})))`) && ready.reserved) await releaseSendGuard(accountId, guardKey);
      return { kind: 'waits', until, busy: false };
    }
    if (error instanceof SmsRefusedError && error.code === 'rate_limited') {
      const until = new Date(Date.now() + TRY_AGAIN_MS);
      await ownJob({ at: until });
      return { kind: 'waits', until, busy: true };
    }
    if (error instanceof Error && error.name === 'UncertainDispatchError') await ownJob({ doneNow: true });
    throw error;
  }
  await ownJob({ doneNow: true });
  if (status && status !== 'failed' && status !== 'skipped') return { kind: 'sent' };
  if (ready.reserved || input.guardKey) await releaseRefusedSlot(accountId, row.id);
  return { kind: 'refused', reason: (await readRow())?.reason ?? 'internal_error' };
}
