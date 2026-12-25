// Queueing of the lead form auto-reply (ie-d). Apart from lead-followup.ts so leads.ts and the needs-review list do not
// load the sending code.
import type { TenantTransaction } from '@/lib/db/tenant';
import { adLeadFollowupEnabled } from './lead-followup-flag';

export const LEAD_FOLLOWUP_JOB = 'meta.lead_followup';
/** An answer later than this is no longer an answer: nothing is sent. */
export const LEAD_FOLLOWUP_MAX_AGE_MS = 24 * 60 * 60_000;
/** Automatic replies to ad leads per workspace and local day, over all forms. */
export const LEAD_FOLLOWUP_DAILY_LIMIT_DEFAULT = 200;
export const LEAD_FOLLOWUP_DAILY_LIMIT_MIN = 1;
export const LEAD_FOLLOWUP_DAILY_LIMIT_MAX = 5000;
/** What a template variable can show. */
export const LEAD_TEMPLATE_FIELDS = ['full_name', 'first_name', 'email', 'form_name', 'ad_name', 'campaign_name'] as const;
export type LeadTemplateField = (typeof LEAD_TEMPLATE_FIELDS)[number];

export const leadFollowupIntentKey = (leadId: string): string => `ad-lead:${leadId}`;

async function insertJobTx(tx: TenantTransaction, accountId: string, leadId: string, dedupeKey: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${LEAD_FOLLOWUP_JOB},${accountId}::uuid,${JSON.stringify({ accountId, leadId })}::jsonb,${dedupeKey},3)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * Queues the one auto-reply of a lead whose answers were just stored, in the same transaction. Only a lead created after
 * its form's rule was switched on counts, so a backfill never messages older leads.
 */
export async function queueLeadFollowupTx(tx: TenantTransaction, accountId: string,
  lead: { id: string; form_id: string | null; lead_created_at: Date | null }): Promise<void> {
  if (!adLeadFollowupEnabled() || !lead.form_id) return;
  const [rule] = await tx.$queryRaw<{ enabled_at: Date | null }[]>`
    SELECT enabled_at FROM meta_lead_followup_rules
    WHERE account_id=${accountId}::uuid AND form_id=${lead.form_id} AND enabled AND consent_confirmed_at IS NOT NULL`;
  if (!rule?.enabled_at || !lead.lead_created_at || lead.lead_created_at < rule.enabled_at) return;
  if (Date.now() - lead.lead_created_at.getTime() > LEAD_FOLLOWUP_MAX_AGE_MS) {
    await tx.$executeRaw`INSERT INTO meta_lead_followups(account_id,lead_id,form_id,status,reason,settled_at)
      VALUES(${accountId}::uuid,${lead.id}::uuid,${lead.form_id},'skipped','lead_too_old',now()) ON CONFLICT DO NOTHING`;
    return;
  }
  const queued = await tx.$queryRaw<{ id: string }[]>`INSERT INTO meta_lead_followups(account_id,lead_id,form_id)
    VALUES(${accountId}::uuid,${lead.id}::uuid,${lead.form_id}) ON CONFLICT(account_id,lead_id) DO NOTHING RETURNING id::text AS id`;
  if (queued[0]) await insertJobTx(tx, accountId, lead.id, `meta-lead-followup:${accountId}:${lead.id}`);
}

const INTENT_KEY = /^ad-lead:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * An admin confirmed that an unclear auto-reply did go out (Settings > Needs review): run its job once more, so the worker
 * records it as sent. It sends nothing itself: the intent is accepted in the same transaction. A no-op for any other key.
 */
export async function queueConfirmedLeadFollowupTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const leadId = INTENT_KEY.exec(intentKey)?.[1];
  if (!leadId) return;
  // 'queued' too: a worker that died while sending never recorded the send as unclear.
  const open = await tx.$queryRaw<unknown[]>`SELECT 1 FROM meta_lead_followups
    WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid AND status IN ('queued','unclear')`;
  if (open.length) await insertJobTx(tx, accountId, leadId, `needs-review:${intentId}`);
}
