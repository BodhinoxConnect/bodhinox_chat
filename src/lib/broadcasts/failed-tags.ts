// The campaign failure tag (v1.3-p, behind CAMPAIGN_FAILURE_TAG_ENABLED): a recipient that finally fails gets
// the campaign's tag in the transaction that records the failure, and a later delivery (after "Retry failed")
// removes it only if a campaign added it and no other campaign's failure still stands for that contact and tag.
// broadcast_failed_tags owns that fact: one row per contact_tags row created here. Every recipient counted as
// Failed is tagged, skipped ones (opted out, blocked, no number) included, so the tag matches the campaign page.
// Except people skipped because they paid (backlog 347): a follow-up to the tag must not reach them.
//
// Tagging never changes a send: it runs in a savepoint, so after a tagging error (logged with ids and the error
// code only) the status update commits without it and a job tries the tag again. Uncertain outcomes are never tagged; they wait for a member to reconcile them.

import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { queueContactEvent } from '@/lib/contacts/tag-write';
import { startCampaignFallbacks } from '@/lib/fallback/trigger';
import { heldDrop } from '@/lib/broadcasts/held-messages';
import { defaultMaxAttempts } from '@/lib/jobs/retry';
import { CANNOT_RECEIVE_CODE, DONE_SINCE_SKIP_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { campaignFailureTagEnabled } from './failure-tag-flag';

/**
 * The codes of "Only numbers that cannot receive WhatsApp messages". Meta uses 131026 for a number that is not on
 * WhatsApp, and for a few other reasons a person cannot receive the message.
 */
export const NOT_ON_WHATSAPP_CODES = [CANNOT_RECEIVE_CODE];

const JOB = 'campaign.failed_tag';
const SYNC_JOB = 'campaign.failed_tag_sync';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One tag change at a time per contact, until the transaction ends: campaigns sharing a tag would otherwise miss
 * each other's uncommitted outcome. The statements after it see what the previous holder committed.
 */
async function lockContacts(tx: TenantTransaction, accountId: string, recipientIds: string[]): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(k) FROM (
    SELECT DISTINCT hashtextextended('campaign-failed-tag:' || r.contact_id::text, 0) AS k
    FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    WHERE r.account_id=${accountId}::uuid AND r.id = ANY(${recipientIds}::uuid[])
      AND r.contact_id IS NOT NULL AND b.failed_tag_id IS NOT NULL ORDER BY k) s`;
}

/**
 * Adds each campaign's failure tag to the contacts of these failed recipients, and queues one tag_added event
 * per tag really added. A contact that already has the tag is left alone. Returns how many tags were added.
 */
export async function applyFailedTag(tx: TenantTransaction, accountId: string, recipientIds: string[]): Promise<number> {
  if (!recipientIds.length) return 0;
  await lockContacts(tx, accountId, recipientIds);
  const added = await tx.$queryRaw<{ contact_tag_id: string }[]>`
    WITH target AS (
      SELECT r.contact_id, b.failed_tag_id AS tag_id, b.id AS broadcast_id
      FROM broadcast_recipients r
      JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      JOIN tags t ON t.account_id=b.account_id AND t.id=b.failed_tag_id AND t.archived_at IS NULL
      WHERE r.account_id=${accountId}::uuid AND r.id = ANY(${recipientIds}::uuid[])
        AND r.status='failed' AND r.outcome_uncertain_at IS NULL AND r.contact_id IS NOT NULL
        AND COALESCE(r.error_code, 0) <> ALL(${[...DONE_SINCE_SKIP_CODES]}::int[])
        AND (NOT b.failed_tag_invalid_only OR r.error_code = ANY(${NOT_ON_WHATSAPP_CODES}::int[]))),
    ins AS (
      INSERT INTO contact_tags(account_id,contact_id,tag_id)
      SELECT DISTINCT ${accountId}::uuid, contact_id, tag_id FROM target
      ON CONFLICT (contact_id,tag_id) DO NOTHING
      RETURNING id,contact_id,tag_id)
    INSERT INTO broadcast_failed_tags(account_id,contact_tag_id,broadcast_id)
    SELECT DISTINCT ON (ins.id) ${accountId}::uuid, ins.id, target.broadcast_id
    FROM ins JOIN target USING (contact_id,tag_id) ORDER BY ins.id, target.broadcast_id
    RETURNING contact_tag_id::text AS contact_tag_id`;
  for (const { contact_tag_id } of added)
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${JOB},${accountId}::uuid,${JSON.stringify({ accountId, contactTagId: contact_tag_id })}::jsonb,
        ${`campaign-failed-tag:${contact_tag_id}`},${defaultMaxAttempts(JOB)})
      ON CONFLICT(dedupe_key) DO NOTHING`;
  return added.length;
}

/** The campaigns whose final failure still justifies contact_tags row ct (same contact, same tag). */
const standingFailure = Prisma.sql`SELECT r2.broadcast_id FROM broadcast_recipients r2
  JOIN broadcasts b2 ON b2.account_id=r2.account_id AND b2.id=r2.broadcast_id
  WHERE r2.account_id=ct.account_id AND r2.contact_id=ct.contact_id AND b2.failed_tag_id=ct.tag_id
    AND r2.status='failed' AND r2.outcome_uncertain_at IS NULL AND COALESCE(r2.error_code, 0) <> ALL(${[...DONE_SINCE_SKIP_CODES]}::int[])
    AND (NOT b2.failed_tag_invalid_only OR r2.error_code = ANY(${NOT_ON_WHATSAPP_CODES}::int[]))`;

/**
 * Removes the failure tag from the contacts of these recipients once their message was delivered (or, with
 * `confirmedSent`, once staff confirmed an unclear send went out, which may never get a delivery status), only where
 * their own campaign added it, and queues the tag_removed event as any tag removal does. While another failure
 * with the same tag stands, the tag stays and that campaign becomes its owner, so its own delivery can remove
 * it. Returns how many tags were removed.
 */
export async function clearFailedTag(tx: TenantTransaction, accountId: string, recipientIds: string[], confirmedSent = false): Promise<number> {
  if (!recipientIds.length) return 0;
  await lockContacts(tx, accountId, recipientIds);
  const reached = ['delivered', 'read', 'replied', ...(confirmedSent ? ['sent'] : [])];
  const owned = Prisma.sql`ct.account_id=${accountId}::uuid AND f.account_id=${accountId}::uuid AND r.account_id=${accountId}::uuid
      AND f.contact_tag_id=ct.id AND r.id = ANY(${recipientIds}::uuid[])
      AND r.broadcast_id=f.broadcast_id AND r.contact_id=ct.contact_id AND r.status = ANY(${reached}::text[])`;
  await tx.$executeRaw`UPDATE broadcast_failed_tags f
    SET broadcast_id=(${standingFailure} ORDER BY r2.broadcast_id LIMIT 1)
    FROM contact_tags ct, broadcast_recipients r WHERE ${owned} AND EXISTS(${standingFailure})`;
  const removed = await tx.$queryRaw<{ contact_id: string; tag_id: string }[]>`
    DELETE FROM contact_tags ct USING broadcast_failed_tags f, broadcast_recipients r
    WHERE ${owned} AND NOT EXISTS(${standingFailure})
    RETURNING ct.contact_id::text AS contact_id, ct.tag_id::text AS tag_id`;
  for (const { contact_id, tag_id } of removed)
    await queueContactEvent(tx, { accountId, contactId: contact_id, event: { type: 'tag_removed', tagId: tag_id } });
  return removed.length;
}

/** Only the SQLSTATE (or Prisma code): the driver message can carry query values. */
export function errorCode(error: unknown): string {
  const e = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } } | null;
  const code = e?.meta?.driverAdapterError?.cause?.originalCode ?? e?.meta?.code ?? e?.code;
  return typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? code : 'unknown';
}

/**
 * Queues the tag change for a worker, in the transaction that recorded these outcomes. For a member's request
 * (their role only reads broadcast_failed_tags) and as the second try after a tagging error. 'sent' is staff
 * confirming an unclear send, never Meta merely accepting one. The job re-reads
 * each recipient, so a late or repeated one never acts on an old outcome.
 */
export async function queueFailedTagSync(tx: TenantTransaction, accountId: string, recipientIds: string[], outcome: 'failed' | 'delivered' | 'sent'): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${SYNC_JOB},${accountId}::uuid,${JSON.stringify({ accountId, recipientIds, outcome })}::jsonb,
      ${`campaign-failed-tag-sync:${randomUUID()}`},${defaultMaxAttempts(SYNC_JOB)})`;
}

/**
 * The status path's entry point, the last step of the transaction that moved these recipients to `status`:
 * failed adds the tag, delivered or read removes it. In a savepoint with a short lock wait, so a tagging error
 * never undoes or repeats the status update; a job then tries the tag again.
 */
export async function syncFailedTag(tx: TenantTransaction, accountId: string, recipientIds: string[], status: string): Promise<void> {
  const operation = status === 'failed' ? applyFailedTag : status === 'delivered' || status === 'read' ? clearFailedTag : null;
  if (!operation || !recipientIds.length) return;
  await tx.$executeRaw`SAVEPOINT campaign_failed_tag`;
  try {
    await tx.$queryRaw`SELECT set_config('lock_timeout','2000',true)`;
    await operation(tx, accountId, recipientIds);
    await tx.$executeRaw`RELEASE SAVEPOINT campaign_failed_tag`;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT campaign_failed_tag`;
    console.error('[campaign-failed-tag] tag not updated, retry queued', { accountId, recipientIds, status, code: errorCode(error) });
    await queueFailedTagSync(tx, accountId, recipientIds, status === 'failed' ? 'failed' : 'delivered');
  }
}

/**
 * Records a refused campaign send, starts the person's backup SMS (v2.3-d) and tags the contact, each when it is on, in one transaction (the
 * worker's send pass). Never for an unclear send. Same values
 * and guard as the plain update it stands in for: a row another pass already marked sent is left alone.
 */
export async function recordFailedRecipient(input: {
  accountId: string; recipientId: string; errorMessage: string; errorCode: number | null;
}): Promise<void> {
  const { accountId } = input;
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`UPDATE broadcast_recipients
      SET status='failed', error_message=${input.errorMessage}, error_code=${input.errorCode}::int, outcome_uncertain_at=NULL
      WHERE account_id=${accountId}::uuid AND id=${input.recipientId}::uuid AND status<>'sent' RETURNING id::text AS id`;
    const ids = rows.map((r) => r.id);
    // The tag last, as after a delivery report: its short lock wait stays on for the rest of the transaction.
    await startCampaignFallbacks(tx, accountId, ids);
    if (campaignFailureTagEnabled()) await syncFailedTag(tx, accountId, ids, 'failed');
  }, getWorkerPrisma());
}

/**
 * Records an accepted campaign send while the backup SMS is on (v2.3-d). Same values as the plain update it stands in for, but Meta's "failed" report
 * can be faster than this: it finds the message in the chat and no person with it yet. Then the person fails here, as that report would have
 * done. The message is locked first, as a report does: one that is being recorded is waited for, and a later one finds the person.
 * `heldAt`: Meta accepted the message but holds it (backlog 70 b); one it dropped meanwhile fails with the code of a held message.
 */
export async function recordSentRecipient(accountId: string, recipientId: string, messageId: string, heldAt: string | null = null): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [message] = await tx.$queryRaw<{ status: string | null; code: number | null; reason: string | null }[]>`SELECT status, error_code AS code,
        '[' || error_code || '] ' || COALESCE(error_title, '') || COALESCE(': ' || NULLIF(error_details, ''), '') AS reason
      FROM messages WHERE account_id=${accountId}::uuid AND message_id=${messageId} ORDER BY id LIMIT 1 FOR SHARE`;
    const failed = message?.status === 'failed';
    const drop = failed && heldAt ? heldDrop(message.code) : null;
    await tx.$executeRaw`UPDATE broadcast_recipients SET status=${failed ? 'failed' : 'sent'}, sent_at=${new Date()}, whatsapp_message_id=${messageId},
        error_message=${failed ? drop?.message ?? message.reason : null}, error_code=${failed ? drop?.code ?? message.code : null}::int, outcome_uncertain_at=NULL,
        held_at=${heldAt && !failed ? new Date(heldAt) : null}
      WHERE account_id=${accountId}::uuid AND id=${recipientId}::uuid`;
    if (!failed) return;
    await startCampaignFallbacks(tx, accountId, [recipientId]);
    if (campaignFailureTagEnabled()) await syncFailedTag(tx, accountId, [recipientId], 'failed');
  }, getWorkerPrisma());
}

/**
 * Marks recipients a send pass skipped (opted out, blocked, no usable number) failed and tags their contacts in
 * one transaction. Same values as the plain update it stands in for.
 */
export async function recordSkippedRecipients(accountId: string, recipientIds: string[], reason: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`UPDATE broadcast_recipients SET status='failed', error_message=${reason}
      WHERE account_id=${accountId}::uuid AND id = ANY(${recipientIds}::uuid[])`;
    await syncFailedTag(tx, accountId, recipientIds, 'failed');
  }, getWorkerPrisma());
}

/** Job campaign.failed_tag_sync: the tag change queueFailedTagSync asked for; nothing while the switch is off. */
export async function handleFailedTagSyncJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const { recipientIds, outcome } = payload;
  if (payload.accountId !== accountId || !Array.isArray(recipientIds) || !recipientIds.every((id) => typeof id === 'string' && UUID.test(id))
    || (outcome !== 'failed' && outcome !== 'delivered' && outcome !== 'sent')) throw new Error('Invalid campaign failed tag sync job');
  if (!campaignFailureTagEnabled()) return;
  await withTenant({ accountId, role: 'owner' },
    (tx) => outcome === 'failed' ? applyFailedTag(tx, accountId, recipientIds as string[])
      : clearFailedTag(tx, accountId, recipientIds as string[], outcome === 'sent'), getWorkerPrisma());
}

/**
 * Job campaign.failed_tag: starts what listens to the new tag (automations, flows, sequence exits). The claim
 * commits first, so a retry never starts them a second time; a tag removed before the job ran starts nothing.
 */
export async function handleFailedTagJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const contactTagId = payload.contactTagId;
  if (payload.accountId !== accountId || typeof contactTagId !== 'string' || !UUID.test(contactTagId))
    throw new Error('Invalid campaign failed tag job');
  const [tag] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ contact_id: string; tag_id: string }[]>`
    UPDATE broadcast_failed_tags f SET dispatched_at=now() FROM contact_tags ct
    WHERE f.account_id=${accountId}::uuid AND f.contact_tag_id=${contactTagId}::uuid AND f.dispatched_at IS NULL
      AND ct.account_id=f.account_id AND ct.id=f.contact_tag_id
    RETURNING ct.contact_id::text AS contact_id, ct.tag_id::text AS tag_id`, getWorkerPrisma());
  if (!tag) return;
  // Loaded on use: the rule and flow engines behind it must not load with the send and webhook paths.
  const [{ dispatchTagAddedEvent }, { createAdminClient }] = await Promise.all([import('@/lib/contacts/tag-events'), import('@/lib/data/admin')]);
  await dispatchTagAddedEvent({
    db: createAdminClient({ accountId, role: 'owner' }), accountId, contactId: tag.contact_id, tagId: tag.tag_id, channel: 'whatsapp',
  });
}
