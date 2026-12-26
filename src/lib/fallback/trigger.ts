// v2.3-d: what starts and what stops a backup, from the delivery reports of WhatsApp (lib/whatsapp/ingest.ts) and from a refused send.
//
// Both run inside the transaction that records the failure or the delivery, so the two never disagree. Nothing is sent here: a backup waits
// FALLBACK_WAIT_MS, because Meta may still report "delivered" after "failed", and its job checks everything again (./check).
import type { TenantTransaction } from '@/lib/db/tenant';
import { SMS_SEND_ATTEMPTS } from '@/lib/sms/config';
import { broadcastGuardKey } from '@/lib/send-guard/guard';
import { mayFallBack } from './codes';
import { sendFallbackEnabled } from './flag';
import { readFallbackRule, type FallbackKind, type FallbackRule, type FallbackValues } from './rule';
import { stopFallbacks } from './settle';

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

async function queueRun(tx: TenantTransaction, accountId: string, id: string, due: Date): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts, run_at)
    VALUES(${FALLBACK_JOB}, ${accountId}::uuid, ${JSON.stringify({ fallbackId: id })}::jsonb, ${`fallback:${id}`}, ${`fallback:${accountId}`}, ${SMS_SEND_ATTEMPTS}, ${due})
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
  if (row && at) await queueRun(tx, source.accountId, row.id, at.due);
  return !!row;
}

/** Runs `work` in a savepoint, so that an error of ours never undoes or repeats the change it stands beside. Without it no backup goes, and one
 * that waits finds the delivery on the message itself. */
async function beside(tx: TenantTransaction, what: string, accountId: string, work: () => Promise<void>): Promise<void> {
  await tx.$executeRaw`SAVEPOINT message_fallback`;
  try {
    await work();
    await tx.$executeRaw`RELEASE SAVEPOINT message_fallback`;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT message_fallback`;
    console.error(`[fallback] ${what} not recorded`, { accountId, error: error instanceof Error ? error.name : 'unknown' });
  }
}

/**
 * The people of a campaign that this transaction marked as failed: each one whose code allows it gets a waiting backup, when the campaign has a rule.
 * Reads the rows again, so an unclear person or another code starts nothing. The values are read when the SMS is sent.
 */
export async function startCampaignFallbacks(tx: TenantTransaction, accountId: string, recipientIds: string[], failedAt = new Date()): Promise<void> {
  if (!recipientIds.length || !sendFallbackEnabled()) return;
  await beside(tx, 'campaign failure', accountId, async () => {
    const people = await tx.$queryRaw<{ id: string; broadcast_id: string; contact_id: string; provider_id: string | null; code: number | null; rule: unknown }[]>`
      SELECT r.id::text AS id, r.broadcast_id::text AS broadcast_id, r.contact_id::text AS contact_id, r.whatsapp_message_id AS provider_id, r.error_code AS code, b.fallback_rule AS rule
      FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      WHERE r.account_id=${accountId}::uuid AND r.id = ANY(${recipientIds}::uuid[]) AND r.status='failed' AND r.outcome_uncertain_at IS NULL AND r.contact_id IS NOT NULL
        AND b.channel='whatsapp' AND b.status<>'cancelled' AND b.fallback_rule IS NOT NULL ORDER BY r.id`;
    for (const person of people) {
      const rule = readFallbackRule(person.rule);
      if (!rule || !mayFallBack(person.code, rule)) continue;
      await insertFallback(tx, { accountId, kind: 'campaign', sourceKey: broadcastGuardKey(person.broadcast_id, person.id), sourceId: person.broadcast_id, contactId: person.contact_id },
        { providerMessageId: person.provider_id, rule, values: null, failure: { code: person.code, at: failedAt } });
    }
  });
}

/**
 * A delivery report of WhatsApp, in the transaction that recorded it.
 *   failed (only when it changed the message or a campaign's person: `changed`): an armed backup waits for its job, or ends when the code allows none;
 *     a campaign's person gets one
 *   delivered or read, also when it changed no row: the message is on the phone, so a backup that has not gone yet never goes
 */
export async function followProviderReport(tx: TenantTransaction, accountId: string, report: { messageId: string; status: string; code: number | null; at: Date; changed: boolean; recipientIds: string[] }): Promise<void> {
  if (!sendFallbackEnabled()) return;
  if (report.status === 'delivered' || report.status === 'read') return beside(tx, 'delivery', accountId, async () => {
    // The usual end of an armed one: nothing is left to tell.
    await tx.$executeRaw`DELETE FROM message_fallbacks WHERE account_id=${accountId}::uuid AND provider_message_id=${report.messageId} AND state='armed'`;
    const open = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM message_fallbacks
      WHERE account_id=${accountId}::uuid AND provider_message_id=${report.messageId} AND state IN ('waiting','running') ORDER BY id FOR UPDATE`;
    await stopFallbacks(tx, accountId, open.map((row) => row.id), 'delivered_after_all');
  });
  if (report.status !== 'failed' || !report.changed) return;
  await beside(tx, 'failure', accountId, async () => {
    const armed = await tx.$queryRaw<{ id: string; rule: unknown }[]>`SELECT id::text AS id, rule FROM message_fallbacks
      WHERE account_id=${accountId}::uuid AND provider_message_id=${report.messageId} AND state='armed' ORDER BY id FOR UPDATE`;
    for (const { id, rule: stored } of armed) {
      const rule = readFallbackRule(stored);
      if (!rule || !mayFallBack(report.code, rule)) { await stopFallbacks(tx, accountId, [id], 'code_not_allowed'); continue; }
      const at = times(report.at);
      await tx.$executeRaw`UPDATE message_fallbacks SET state='waiting', reason_code=${report.code}::int, due_at=${at.due}, expires_at=${at.expires} WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
      await queueRun(tx, accountId, id, at.due);
    }
  });
  await startCampaignFallbacks(tx, accountId, report.recipientIds, report.at);
}
