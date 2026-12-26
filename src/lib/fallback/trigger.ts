// v2.3-d: what starts and what stops a backup, from the delivery reports of WhatsApp (lib/whatsapp/ingest.ts) and from a refused send.
//
// Both run inside the transaction that records the failure or the delivery, so the two never disagree. Nothing is sent here: a backup waits
// FALLBACK_WAIT_MS, because Meta may still report "delivered" after "failed", and its job checks everything again (./check).
import type { TenantTransaction } from '@/lib/db/tenant';
import { UUID_RE } from '@/lib/contacts/profile';
import { SMS_SEND_ATTEMPTS } from '@/lib/sms/config';
import { broadcastGuardKey } from '@/lib/send-guard/guard';
import { MARKETING_LIMIT_CODE } from '@/lib/whatsapp/send-refusal-codes';
import { mayFallBack } from './codes';
import { queueFallbackEmail } from './email-queue';
import { sendFallbackEnabled, smsStepOf } from './flag';
import { readFallbackRule, type FallbackKind, type FallbackRule, type FallbackValues } from './rule';
import { fallbackTx, stopFallbacks } from './settle';

export const FALLBACK_JOB = 'fallback.run';
export const FALLBACK_WAIT_MS = 2 * 60_000;
/** Later than this after the failure the message is old news. */
export const FALLBACK_EXPIRY_MS = 24 * 60 * 60_000;

export interface FallbackSource {
  accountId: string;
  kind: FallbackKind;
  /** Names the source message for good: the intent key of its send without the workspace; for a campaign broadcastGuardKey(campaign, person). It is also
   * the name of the message's place in the weekly marketing limit, which a promotional backup uses again. */
  sourceKey: string;
  /** The campaign, the flow run, the store event or the order. */
  sourceId: string;
  contactId: string;
}

/** `failedAt` cannot lie in the future: a clock that is ahead must not make the wait or the life of a backup longer. */
const times = (failedAt: Date) => ({ due: new Date(Date.now() + FALLBACK_WAIT_MS), expires: new Date(Math.min(failedAt.getTime(), Date.now()) + FALLBACK_EXPIRY_MS) });

/** Promotional backups have a lane of their own, as in smsLaneKey: those of a night all come due at 10:00, and a service one must not wait for them. */
async function queueRun(tx: TenantTransaction, accountId: string, id: string, rule: FallbackRule, code: number, due: Date): Promise<void> {
  const sms = smsStepOf(rule);
  if (!sms) return queueFallbackEmail(tx, accountId, id, { marketing: rule.marketing || code === MARKETING_LIMIT_CODE, due, dedupe: `fallback:${id}` });
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts, run_at)
    VALUES(${FALLBACK_JOB}, ${accountId}::uuid, ${JSON.stringify({ fallbackId: id })}::jsonb, ${`fallback:${id}`},
      CASE WHEN EXISTS (SELECT 1 FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${sms.template_id}::uuid AND category='promotional')
        THEN ${`fallback:promo:${accountId}`} ELSE ${`fallback:${accountId}`} END, ${SMS_SEND_ATTEMPTS}, ${due})
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

/** Writes the one row of a source message: waiting for its job when the message has failed already (`code`), else armed. The unique source key
 * makes every repeat a no-op. */
export async function insertFallback(tx: TenantTransaction, source: FallbackSource, input: { providerMessageId: string | null; rule: FallbackRule; values: FallbackValues | null;
  failure: { code: number; at: Date } | null }): Promise<boolean> {
  const at = input.failure && times(input.failure.at);
  const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO message_fallbacks(account_id, source_kind, source_key, source_id, contact_id, provider_message_id, rule, "values", state, reason_code, due_at, expires_at)
    VALUES(${source.accountId}::uuid, ${source.kind}, ${source.sourceKey}, ${source.sourceId}::uuid, ${source.contactId}::uuid, ${input.providerMessageId}, ${JSON.stringify(input.rule)}::jsonb,
      ${input.values && JSON.stringify(input.values)}::jsonb, ${at ? 'waiting' : 'armed'}, ${input.failure?.code ?? null}::int, ${at?.due ?? null}, ${at?.expires ?? null})
    ON CONFLICT (account_id, source_key) DO NOTHING RETURNING id::text AS id`;
  if (row && at) await queueRun(tx, source.accountId, row.id, input.rule, input.failure!.code, at.due);
  return !!row;
}

/** What failed: a message, by its delivery report (its armed backup), and people of a campaign. */
interface Failure { messageId: string | null; code: number | null; at: Date; recipientIds: string[] }

/** Starts the backups of a failure. Every row is read again and the source key is unique, so a repeat starts nothing twice. */
async function startBackups(tx: TenantTransaction, accountId: string, failure: Failure): Promise<void> {
  const armed = failure.messageId ? await tx.$queryRaw<{ id: string; rule: unknown }[]>`SELECT id::text AS id, rule FROM message_fallbacks
    WHERE account_id=${accountId}::uuid AND provider_message_id=${failure.messageId} AND state='armed' ORDER BY id FOR UPDATE` : [];
  for (const { id, rule: stored } of armed) {
    const rule = readFallbackRule(stored);
    if (!rule || !mayFallBack(failure.code, rule)) { await stopFallbacks(tx, accountId, [id], 'code_not_allowed'); continue; }
    const at = times(failure.at);
    await tx.$executeRaw`UPDATE message_fallbacks SET state='waiting', reason_code=${failure.code}::int, due_at=${at.due}, expires_at=${at.expires} WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    await queueRun(tx, accountId, id, rule, failure.code, at.due);
  }
  if (!failure.recipientIds.length) return;
  const people = await tx.$queryRaw<{ id: string; broadcast_id: string; contact_id: string; provider_id: string | null; code: number | null; rule: unknown; utility: boolean }[]>`
    SELECT r.id::text AS id, r.broadcast_id::text AS broadcast_id, r.contact_id::text AS contact_id, r.whatsapp_message_id AS provider_id, r.error_code AS code, b.fallback_rule AS rule,
      (SELECT COALESCE(bool_and(upper(t.category)='UTILITY'), false) FROM message_templates t WHERE t.account_id=r.account_id
        AND t.name=COALESCE(v.template_name, b.template_name) AND t.language=COALESCE(v.template_language, b.template_language)) AS utility
    FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      LEFT JOIN broadcast_variants v ON v.account_id=r.account_id AND v.broadcast_id=r.broadcast_id AND v.id=r.variant_id
    WHERE r.account_id=${accountId}::uuid AND r.id = ANY(${failure.recipientIds}::uuid[]) AND r.status='failed' AND r.outcome_uncertain_at IS NULL AND r.contact_id IS NOT NULL
      AND b.channel='whatsapp' AND b.status<>'cancelled' AND b.fallback_rule IS NOT NULL ORDER BY r.id`;
  for (const person of people) {
    const rule = readFallbackRule(person.rule);
    if (!rule || !mayFallBack(person.code, rule)) continue;
    // Meta can move a template to marketing after the campaign was made: the category of the template this person got (A/B: of their version) counts as
    // it is now. Anything that is not surely "Utility", a template that is gone too, takes a promotional SMS only (./check).
    rule.marketing ||= !person.utility;
    await insertFallback(tx, { accountId, kind: 'campaign', sourceKey: broadcastGuardKey(person.broadcast_id, person.id), sourceId: person.broadcast_id, contactId: person.contact_id },
      { providerMessageId: person.provider_id, rule, values: null, failure: { code: person.code, at: failure.at } });
  }
}

/**
 * Runs `work` in a savepoint with a short lock wait (a merge or an erasure can hold the contact or the backup for minutes), so that an error of ours
 * never undoes, delays or repeats the change it stands beside. A failure (`retry`) is then tried again by a job, in no lane, because it may wait for
 * the same lock; a delivery needs none: a backup that waits finds it on the message itself.
 */
async function beside(tx: TenantTransaction, what: string, accountId: string, work: () => Promise<void>, retry?: Failure): Promise<void> {
  await tx.$executeRaw`SAVEPOINT message_fallback`;
  try {
    const [{ before }] = await tx.$queryRaw<{ before: string }[]>`SELECT current_setting('lock_timeout') AS before, set_config('lock_timeout', '2000', true)`;
    await work();
    // RELEASE keeps a setting: the caller's next statements get their own wait back.
    await tx.$queryRaw`SELECT set_config('lock_timeout', ${before}, true)`;
    await tx.$executeRaw`RELEASE SAVEPOINT message_fallback`;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT message_fallback`;
    console.error(`[fallback] ${what} not recorded`, { accountId, error: error instanceof Error ? error.name : 'unknown', retry: !!retry });
    if (retry) await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, max_attempts)
      VALUES(${FALLBACK_JOB}, ${accountId}::uuid, ${JSON.stringify({ failed: retry })}::jsonb, ${SMS_SEND_ATTEMPTS})`;
  }
}

const start = (tx: TenantTransaction, what: string, accountId: string, failure: Failure) => beside(tx, what, accountId, () => startBackups(tx, accountId, failure), failure);

/** The second try, in a transaction of its own: an error makes the job try again. */
export async function startFailedAgain(accountId: string, stored: unknown): Promise<void> {
  const { messageId, code, at, recipientIds } = (stored ?? {}) as Record<string, unknown>;
  const failedAt = new Date(typeof at === 'string' ? at : NaN);
  if (!Number.isFinite(failedAt.getTime()) || !Array.isArray(recipientIds) || !recipientIds.every((id) => typeof id === 'string' && UUID_RE.test(id))) throw new Error('Invalid fallback job');
  if (!sendFallbackEnabled()) return;
  await fallbackTx(accountId, (tx) => startBackups(tx, accountId, { messageId: typeof messageId === 'string' ? messageId : null, code: typeof code === 'number' ? code : null, at: failedAt, recipientIds }));
}

/**
 * The people of a campaign that this transaction marked as failed: each one whose code allows it gets a waiting backup, when the campaign has a rule.
 * Reads the rows again, so an unclear person or another code starts nothing. The values are read when the SMS is sent.
 */
export async function startCampaignFallbacks(tx: TenantTransaction, accountId: string, recipientIds: string[], failedAt = new Date()): Promise<void> {
  if (!recipientIds.length || !sendFallbackEnabled()) return;
  await start(tx, 'campaign failure', accountId, { messageId: null, code: null, at: failedAt, recipientIds });
}

/**
 * A delivery report of WhatsApp, in the transaction that recorded it.
 *   failed (only when it changed the message or a campaign's person: `changed`): an armed backup waits for its job, or ends when the code allows none;
 *     a campaign's person gets one
 *   delivered or read, also when it changed no row: the message is on the phone, so a backup that has not gone yet never goes
 */
export async function followProviderReport(tx: TenantTransaction, accountId: string, report: { messageId: string; status: string; code: number | null; at: Date; changed: boolean; recipientIds: string[] }): Promise<void> {
  if (!sendFallbackEnabled()) return;
  if (report.status === 'delivered' || report.status === 'read') {
    // Nearly every report ends here: one indexed read, after the message is locked, so a backup that is armed meanwhile reads the delivery there.
    const any = await tx.$queryRaw<unknown[]>`SELECT 1 FROM message_fallbacks WHERE account_id=${accountId}::uuid AND provider_message_id=${report.messageId} AND state IN ('armed','waiting','running') LIMIT 1`;
    if (any.length) await beside(tx, 'delivery', accountId, async () => {
      // The usual end of an armed one: nothing is left to tell.
      await tx.$executeRaw`DELETE FROM message_fallbacks WHERE account_id=${accountId}::uuid AND provider_message_id=${report.messageId} AND state='armed'`;
      const open = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM message_fallbacks
        WHERE account_id=${accountId}::uuid AND provider_message_id=${report.messageId} AND state IN ('waiting','running') ORDER BY id FOR UPDATE`;
      await stopFallbacks(tx, accountId, open.map((row) => row.id), 'delivered_after_all');
    });
  } else if (report.status === 'failed' && report.changed) {
    await start(tx, 'failure', accountId, { messageId: report.messageId, code: report.code, at: report.at, recipientIds: report.recipientIds });
  }
}
