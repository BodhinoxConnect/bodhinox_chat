// Queueing of "new leads to a Google Sheet" (backlog 55) and its switch. Apart from lead-sheet.ts so leads.ts and the
// needs-review list do not load the Google code.
import type { TenantTransaction } from '@/lib/db/tenant';

export const LEAD_SHEET_JOB = 'meta.lead_sheet';
/** Retried over about 7.5 hours: a short fault at Google must not leave a lead out of the sheet. */
export const LEAD_SHEET_ATTEMPTS = 8;

/**
 * AD_LEAD_SHEET_ENABLED (exactly "true", web and worker; default off). Off: no row state or job is written, a job already
 * queued settles 'disabled', the route answers 404, and no response carries a new key. Also needs Google Sheets
 * (GOOGLE_SHEETS_ENABLED and its client) and a connected Google account.
 */
export function adLeadSheetEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AD_LEAD_SHEET_ENABLED === 'true';
}

export const leadSheetIntentKey = (leadId: string): string => `lead-sheet:${leadId}`;

async function insertJobTx(tx: TenantTransaction, accountId: string, leadId: string, dedupeKey: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${LEAD_SHEET_JOB},${accountId}::uuid,${JSON.stringify({ accountId, leadId })}::jsonb,${dedupeKey},${LEAD_SHEET_ATTEMPTS})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * Queues the one sheet row of a lead whose answers were just stored, in the same transaction. Only a lead created after
 * its form's rule was switched on counts, so a backfill never copies older leads.
 */
export async function queueLeadSheetTx(tx: TenantTransaction, accountId: string,
  lead: { id: string; form_id: string | null; lead_created_at: Date | null }): Promise<void> {
  if (!adLeadSheetEnabled() || !lead.form_id || !lead.lead_created_at) return;
  const queued = await tx.$queryRaw<{ id: string }[]>`INSERT INTO meta_lead_sheet_rows(account_id,lead_id,form_id)
    SELECT account_id,${lead.id}::uuid,form_id FROM meta_lead_sheet_rules
    WHERE account_id=${accountId}::uuid AND form_id=${lead.form_id} AND enabled AND enabled_at <= ${lead.lead_created_at}
    ON CONFLICT(account_id,lead_id) DO NOTHING RETURNING id::text AS id`;
  if (queued[0]) await insertJobTx(tx, accountId, lead.id, `meta-lead-sheet:${accountId}:${lead.id}`);
}

const INTENT_KEY = /^lead-sheet:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * An admin found the row in the sheet (Settings > Needs review): run its job once more, so the worker records it as added.
 * It writes nothing to the sheet: the intent is accepted in the same transaction. A no-op for any other key.
 */
export async function queueConfirmedLeadSheetTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const leadId = INTENT_KEY.exec(intentKey)?.[1];
  if (!leadId) return;
  const open = await tx.$queryRaw<unknown[]>`SELECT 1 FROM meta_lead_sheet_rows
    WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid AND status IN ('queued','unclear')`;
  if (open.length) await insertJobTx(tx, accountId, leadId, `needs-review:${intentId}`);
}
