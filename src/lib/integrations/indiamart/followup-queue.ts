// Queueing of the IndiaMART auto-reply (ie-g). Apart from followup.ts so leads.ts and the needs-review list do not load the sending code.
import type { TenantTransaction } from '@/lib/db/tenant';
import { ANSWERED_QUERY_TYPES, FOLLOWUP_MAX_AGE_MS, INDIAMART_FOLLOWUP_JOB, indiamartEnabled, type IndiamartFollowupReason } from './config';

export const indiamartIntentKey = (leadId: string): string => `indiamart-lead:${leadId}`;

/** One buyer's replies run one at a time (lane_key), so the second enquiry of a pull sees that the first was answered and is skipped. */
async function insertJobTx(tx: TenantTransaction, accountId: string, leadId: string, contactId: string | null, dedupeKey: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts,lane_key)
    VALUES(${INDIAMART_FOLLOWUP_JOB},${accountId}::uuid,${JSON.stringify({ accountId, leadId })}::jsonb,${dedupeKey},3,
      ${contactId ? `indiamart-followup:${accountId}:${contactId}` : null})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * Queues the one auto-reply of an enquiry that was just stored, in the same transaction. Only an enquiry sent after the rule was
 * switched on counts, so a first pull or a catch-up never messages older buyers.
 */
export async function queueIndiamartFollowupTx(tx: TenantTransaction, accountId: string,
  lead: { id: string; query_time: Date | null; query_type: string | null; contact_id: string | null }): Promise<void> {
  if (!indiamartEnabled()) return;
  const [rule] = await tx.$queryRaw<{ followup_enabled_at: Date | null }[]>`
    SELECT followup_enabled_at FROM indiamart_connections
    WHERE account_id=${accountId}::uuid AND followup_enabled AND consent_confirmed_at IS NOT NULL`;
  if (!rule?.followup_enabled_at || !lead.query_time || lead.query_time < rule.followup_enabled_at) return;
  const reason: IndiamartFollowupReason | null = !lead.query_type || !ANSWERED_QUERY_TYPES.includes(lead.query_type) ? 'type_not_answered'
    : Date.now() - lead.query_time.getTime() > FOLLOWUP_MAX_AGE_MS ? 'lead_too_old' : null;
  if (reason) {
    await tx.$executeRaw`UPDATE indiamart_leads SET followup_status='skipped', followup_reason=${reason}, followup_settled_at=now()
      WHERE account_id=${accountId}::uuid AND id=${lead.id}::uuid`;
    return;
  }
  await tx.$executeRaw`UPDATE indiamart_leads SET followup_status='queued' WHERE account_id=${accountId}::uuid AND id=${lead.id}::uuid`;
  await insertJobTx(tx, accountId, lead.id, lead.contact_id, `indiamart-followup:${accountId}:${lead.id}`);
}

const INTENT_KEY = /^indiamart-lead:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * An admin confirmed that an unclear auto-reply did go out (Settings > Needs review): run its job once more, so the worker records it as
 * sent. It sends nothing itself: the intent is accepted in the same transaction. A no-op for any other key.
 */
export async function queueConfirmedIndiamartFollowupTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const leadId = INTENT_KEY.exec(intentKey)?.[1];
  if (!leadId) return;
  // 'queued' too: a worker that died while sending never recorded the send as unclear.
  const [open] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT contact_id::text AS contact_id FROM indiamart_leads
    WHERE account_id=${accountId}::uuid AND id=${leadId}::uuid AND followup_status IN ('queued','unclear')`;
  if (open) await insertJobTx(tx, accountId, leadId, open.contact_id, `needs-review:${intentId}`);
}
