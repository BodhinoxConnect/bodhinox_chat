// The campaign failure tag (v1.3-p, behind CAMPAIGN_FAILURE_TAG_ENABLED): a recipient that finally fails gets
// the campaign's tag in the transaction that records the failure, and a later delivery (after "Retry failed")
// removes it only if this campaign added it. broadcast_failed_tags owns that fact: one row per contact_tags row
// created here.
//
// Tagging never changes a send: it runs in a savepoint, so a tagging error is logged (ids only) and the status
// update commits without it. Uncertain outcomes are never tagged; they wait for a member to reconcile them.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { queueContactEvent } from '@/lib/contacts/tag-write';
import { defaultMaxAttempts } from '@/lib/jobs/retry';
import { CANNOT_RECEIVE_CODE } from '@/lib/whatsapp/send-refusal-codes';

/**
 * The codes of "Only numbers that cannot receive WhatsApp messages". Meta uses 131026 for a number that is not on
 * WhatsApp, and for a few other reasons a person cannot receive the message.
 */
export const NOT_ON_WHATSAPP_CODES = [CANNOT_RECEIVE_CODE];

const JOB = 'campaign.failed_tag';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Adds each campaign's failure tag to the contacts of these failed recipients, and queues one tag_added event
 * per tag really added. A contact that already has the tag is left alone. Returns how many tags were added.
 */
export async function applyFailedTag(tx: TenantTransaction, accountId: string, recipientIds: string[]): Promise<number> {
  if (!recipientIds.length) return 0;
  const added = await tx.$queryRaw<{ contact_tag_id: string }[]>`
    WITH target AS (
      SELECT r.contact_id, b.failed_tag_id AS tag_id, b.id AS broadcast_id
      FROM broadcast_recipients r
      JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      JOIN tags t ON t.account_id=b.account_id AND t.id=b.failed_tag_id AND t.archived_at IS NULL
      WHERE r.account_id=${accountId}::uuid AND r.id = ANY(${recipientIds}::uuid[])
        AND r.status='failed' AND r.outcome_uncertain_at IS NULL AND r.contact_id IS NOT NULL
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

/**
 * Removes the failure tag from the contacts of these recipients, only where their own campaign added it, and
 * queues the tag_removed event as any tag removal does. Returns how many tags were removed.
 */
export async function clearFailedTag(tx: TenantTransaction, accountId: string, recipientIds: string[]): Promise<number> {
  if (!recipientIds.length) return 0;
  const removed = await tx.$queryRaw<{ contact_id: string; tag_id: string }[]>`
    DELETE FROM contact_tags ct USING broadcast_failed_tags f, broadcast_recipients r
    WHERE ct.account_id=${accountId}::uuid AND f.account_id=${accountId}::uuid AND r.account_id=${accountId}::uuid
      AND f.contact_tag_id=ct.id AND r.id = ANY(${recipientIds}::uuid[])
      AND r.broadcast_id=f.broadcast_id AND r.contact_id=ct.contact_id
    RETURNING ct.contact_id::text AS contact_id, ct.tag_id::text AS tag_id`;
  for (const { contact_id, tag_id } of removed)
    await queueContactEvent(tx, { accountId, contactId: contact_id, event: { type: 'tag_removed', tagId: tag_id } });
  return removed.length;
}

/**
 * The status path's entry point, the last step of the transaction that moved these recipients to `status`:
 * failed adds the tag, delivered or read removes it. In a savepoint with a short lock wait, so a tagging error
 * never undoes or repeats the status update.
 */
export async function syncFailedTag(tx: TenantTransaction, accountId: string, recipientIds: string[], status: string): Promise<void> {
  const operation = status === 'failed' ? applyFailedTag : status === 'delivered' || status === 'read' ? clearFailedTag : null;
  if (!operation || !recipientIds.length) return;
  await tx.$executeRaw`SAVEPOINT campaign_failed_tag`;
  try {
    await tx.$queryRaw`SELECT set_config('lock_timeout','2000',true)`;
    await operation(tx, accountId, recipientIds);
    await tx.$executeRaw`RELEASE SAVEPOINT campaign_failed_tag`;
  } catch {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT campaign_failed_tag`;
    // Ids only: the driver message can carry query values.
    console.error('[campaign-failed-tag] tag not updated', { accountId, recipientIds, status });
  }
}

/**
 * Records a refused campaign send and tags the contact in one transaction (the worker's send pass). Same values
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
    await syncFailedTag(tx, accountId, rows.map((r) => r.id), 'failed');
  }, getWorkerPrisma());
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
