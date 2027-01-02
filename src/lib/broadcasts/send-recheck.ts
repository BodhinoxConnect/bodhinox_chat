/**
 * Recipients are fixed when a campaign is made. One to people who had not done something checks each of them again right before
 * the send, on every pass (a schedule, a pause, "Retry failed"), and leaves out who has done it since: paid (backlog 347,
 * ./payment-groups) or completed the WhatsApp form (backlog 180). What it needs is frozen in broadcasts.audience_filter, so
 * neither a later change to the segment nor a switch turned off matters.
 */
import type { AudienceFilter } from '@/lib/audience/filter';
import type { TenantTransaction } from '@/lib/db/tenant';
import { ALREADY_PAID_SKIP_CODE, ALREADY_PAID_SKIP_MESSAGE, FORM_COMPLETED_SKIP_CODE, FORM_COMPLETED_SKIP_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';
import { alreadyPaid, storedUnpaidSources, unpaidSources } from './payment-groups';

/**
 * The forms a campaign's people had not completed. `ever`: any completion counts. Not with "any" and other conditions: a person may
 * then be in the audience for another reason, so only a completion after the campaign was made counts.
 */
interface UncompletedForms { ids: string[]; ever: boolean }
export interface FrozenRecheck { skipIfPaidSince?: string[]; skipIfFormCompleted?: UncompletedForms }
export interface SendRecheck { paid: string[] | null; forms: UncompletedForms | null }

/** What a campaign with this segment keeps in audience_filter beside the audience. */
export function freezeRecheck(filter: AudienceFilter): FrozenRecheck {
  const paid = unpaidSources(filter);
  const ids = [...new Set(filter.conditions.flatMap((c) => (c.field === 'form_status' && c.op === 'not_completed' ? [c.formId.toLowerCase()] : [])))];
  return {
    ...(paid && { skipIfPaidSince: paid }),
    ...(ids.length > 0 && { skipIfFormCompleted: { ids, ever: filter.match !== 'any' || filter.conditions.length === 1 } }),
  };
}

/** The same read back from a stored audience_filter; null when the campaign needs no check. */
export function storedRecheck(audienceFilter: unknown): SendRecheck | null {
  const paid = storedUnpaidSources(audienceFilter);
  const stored = (audienceFilter as { skipIfFormCompleted?: Partial<UncompletedForms> } | null)?.skipIfFormCompleted;
  const ids = Array.isArray(stored?.ids) ? stored.ids.filter((id) => typeof id === 'string') : [];
  const forms = ids.length ? { ids, ever: stored?.ever === true } : null;
  return paid || forms ? { paid, forms } : null;
}

/** Whether this recipient completed one of the forms. The two safeguards of alreadyPaid: the contact is read now, and a send that went out, or may have, keeps its own result. */
async function formCompleted(tx: TenantTransaction, accountId: string, input: { recipientId: string; forms: UncompletedForms; intentKeys: readonly string[] }): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ done: boolean }[]>`
    SELECT EXISTS(SELECT 1 FROM whatsapp_form_sessions s WHERE s.account_id=r.account_id AND s.contact_id=r.contact_id AND s.form_id = ANY(${input.forms.ids}::uuid[])
        AND s.completed_at IS NOT NULL AND (${input.forms.ever} OR s.completed_at >= b.created_at))
      AND NOT EXISTS(SELECT 1 FROM outbound_intents i WHERE i.account_id=${accountId}::uuid
        AND i.idempotency_key = ANY(${input.intentKeys.map((key) => `${accountId}:${key}`)}::text[]) AND i.status<>'failed') AS done
    FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    WHERE r.account_id=${accountId}::uuid AND r.id=${input.recipientId}::uuid`;
  return row?.done === true;
}

/** Why this recipient must be skipped now, or null. `intentKeys`: their send intents of this attempt. */
export async function recheckRefusal(tx: TenantTransaction, accountId: string,
  { recheck, ...input }: { recipientId: string; recheck: SendRecheck; intentKeys: readonly string[] }): Promise<{ code: number; message: string } | null> {
  if (recheck.paid && await alreadyPaid(tx, accountId, { ...input, sources: recheck.paid })) return { code: ALREADY_PAID_SKIP_CODE, message: ALREADY_PAID_SKIP_MESSAGE };
  if (recheck.forms && await formCompleted(tx, accountId, { ...input, forms: recheck.forms })) return { code: FORM_COMPLETED_SKIP_CODE, message: FORM_COMPLETED_SKIP_MESSAGE };
  return null;
}
