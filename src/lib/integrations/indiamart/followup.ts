// The IndiaMART auto-reply (ie-g): one approved WhatsApp template to a buyer who sent an enquiry, once per enquiry. leads.ts queues it
// (followup-queue.ts) in the transaction that stores the enquiry.
//
// Consent is the admin's recorded confirmation that buyers may be messaged on WhatsApp (a database check refuses a live rule without it).
// The buyer is still never opted in to anything, and a blocked or opted-out contact gets nothing. This is a normal paid template. The send
// goes through dispatchOnce, so an unclear outcome is listed under Settings > Needs review and never sent again by itself. Nothing is
// logged; the row holds the result as a fixed code.
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { automationTemplateRefusal } from '@/lib/automations/template-check';
import { isSuspended } from '@/lib/billing/suspension';
import { isVariableMap } from '@/lib/commerce/variable-map';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { isConsentSuppressed, suppressedReason } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { assertTemplateOnNumber } from '@/lib/whatsapp/sender-config';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';
import {
  FOLLOWUP_MAX_AGE_MS, INDIAMART_TEMPLATE_FIELDS, indiamartEnabled, type IndiamartFollowupReason, type IndiamartFollowupStatus,
  type IndiamartTemplateField,
} from './config';
import { indiamartIntentKey } from './followup-queue';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = new Set<string>(INDIAMART_TEMPLATE_FIELDS);

export interface IndiamartLeadValues { sender_name: string | null; sender_company: string | null; product_name: string | null; sender_city: string | null }

/** The template's body values in order, or null when one is empty or is not a field we know. */
export function resolveIndiamartVariables(variableMap: unknown, lead: IndiamartLeadValues): string[] | null {
  if (!isVariableMap(variableMap) || Object.values(variableMap).some((field) => !FIELDS.has(field))) return null;
  const values: Record<IndiamartTemplateField, string | null> = {
    sender_name: lead.sender_name, first_name: lead.sender_name?.trim().split(/\s+/)[0] ?? null,
    company: lead.sender_company, product: lead.product_name, city: lead.sender_city,
  };
  const count = Math.max(0, ...Object.keys(variableMap).map(Number));
  const out: string[] = [];
  for (let i = 1; i <= count; i++) {
    const field = variableMap[String(i)] as IndiamartTemplateField | undefined;
    // Meta refuses line breaks and long runs of spaces in a template value.
    const text = ((field && values[field]) ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    out.push(text.slice(0, 1000));
  }
  return out;
}

type LeadRow = IndiamartLeadValues & {
  status: string; connection_id: string; contact_id: string | null; query_time: Date | null; followup_status: IndiamartFollowupStatus | null;
  followup_reason: string | null;
};
type RuleRow = {
  id: string; followup_enabled: boolean; template_name: string | null; template_language: string | null; whatsapp_config_id: string | null;
  variable_map: unknown; consent_confirmed_at: Date | null;
};
type Settled = { kind: 'settle'; status: Exclude<IndiamartFollowupStatus, 'queued'>; reason: IndiamartFollowupReason | null };
type Plan = Settled | { kind: 'noop' }
  | { kind: 'send'; templateName: string; templateLanguage: string | null; params: string[]; contactPhone: string; configId: string; wabaId: string | null };

/** Records the result. 'sent', 'skipped' and 'failed' are final: a slower second worker never overwrites them. Only our own
 * 'error' stays open, so the job can be queued again once the cause is fixed. */
async function settleTx(tx: TenantTransaction, accountId: string, leadId: string, status: Settled['status'], reason: IndiamartFollowupReason | null,
  templateName: string | null): Promise<void> {
  await tx.$executeRaw`UPDATE indiamart_leads
    SET followup_status=${status}, followup_reason=${reason}, followup_template=COALESCE(${templateName}::text, followup_template), followup_settled_at=now()
    WHERE account_id=${accountId}::uuid AND id=${leadId}::uuid AND (followup_status IN ('queued','unclear') OR followup_reason='error')`;
}

/** What an earlier attempt's outbound intent says happened; null when no send was ever claimed. */
async function intentOutcomeTx(tx: TenantTransaction, accountId: string, leadId: string): Promise<Settled | null> {
  const [intent] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${indiamartIntentKey(leadId)}`}`;
  if (!intent) return null;
  if (intent.status === 'accepted') return { kind: 'settle', status: 'sent', reason: null };
  if (intent.status === 'failed') return { kind: 'settle', status: 'failed', reason: 'provider_rejected' };
  return { kind: 'settle', status: 'unclear', reason: 'outcome_unknown' };
}

// shortcut: same steps as meta-ads/lead-followup.ts; merge the two once both are live
async function planTx(tx: TenantTransaction, accountId: string, leadId: string): Promise<Plan> {
  const skip = (reason: IndiamartFollowupReason): Settled => ({ kind: 'settle', status: 'skipped', reason });
  const fail = (reason: IndiamartFollowupReason): Settled => ({ kind: 'settle', status: 'failed', reason });
  const [lead] = await tx.$queryRaw<LeadRow[]>`
    SELECT status, connection_id::text AS connection_id, contact_id::text AS contact_id, query_time, followup_status, followup_reason,
      sender_name, sender_company, product_name, sender_city
    FROM indiamart_leads WHERE account_id=${accountId}::uuid AND id=${leadId}::uuid`;
  if (!lead || (lead.followup_status !== 'queued' && lead.followup_status !== 'unclear' && lead.followup_reason !== 'error')) return { kind: 'noop' };
  // An earlier attempt already claimed the send: its intent decides the outcome, never a fresh plan.
  const outcome = await intentOutcomeTx(tx, accountId, leadId);
  if (outcome) return outcome;
  // Unclear without an intent: an admin chose "Send again" in Needs review, however old the enquiry is by now.
  const sendAgain = lead.followup_status === 'unclear';

  if (!indiamartEnabled()) return skip('disabled');
  if (lead.status === 'erased') return skip('lead_erased');
  // Checked before the send is claimed: the sender would refuse it inside the intent, which then reads as unclear.
  if (await isSuspended(tx, accountId)) return skip('workspace_suspended');
  const [rule] = await tx.$queryRaw<RuleRow[]>`
    SELECT id::text AS id, followup_enabled, template_name, template_language, whatsapp_config_id::text AS whatsapp_config_id, variable_map,
      consent_confirmed_at
    FROM indiamart_connections WHERE account_id=${accountId}::uuid`;
  if (!rule) return skip('not_connected');
  // An enquiry of another IndiaMART connection (the workspace connected anew since) is never answered.
  if (rule.id !== lead.connection_id) return skip('connection_changed');
  if (!rule.followup_enabled || !rule.template_name) return skip('rule_disabled');
  if (!rule.consent_confirmed_at) return skip('no_consent');
  if (!sendAgain && (!lead.query_time || Date.now() - lead.query_time.getTime() > FOLLOWUP_MAX_AGE_MS)) return skip('lead_too_old');
  if (!lead.contact_id) return skip('no_phone');
  const [contact] = await tx.$queryRaw<{ phone: string | null; blocked_at: Date | null; opted_out_at: Date | null }[]>`
    SELECT phone, blocked_at, opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${lead.contact_id}::uuid`;
  if (!contact) return skip('contact_missing');
  if (contact.blocked_at) return skip('contact_blocked');
  if (contact.opted_out_at) return skip('contact_opted_out');
  // A buyer who sends several enquiries hears from us once a day. No lock here: the jobs of one buyer run one at a time (lane_key).
  const recent = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM indiamart_leads
    WHERE account_id=${accountId}::uuid AND contact_id=${lead.contact_id}::uuid AND id<>${leadId}::uuid
      AND followup_status IN ('sent','unclear') AND followup_settled_at > now() - interval '24 hours' LIMIT 1`;
  if (recent.length) return skip('recent_followup');
  let config;
  try {
    config = await getNumberConfig(tx, accountId, rule.whatsapp_config_id);
  } catch (error) {
    if (error instanceof NoNumberError) return fail('number_unavailable');
    throw error;
  }
  if (isNumberDisconnected(config)) return fail('number_unavailable');
  const digits = normalizePhone(contact.phone ?? '');
  if (!digits) return skip('no_phone');
  const params = resolveIndiamartVariables(rule.variable_map, lead);
  if (!params) return skip('missing_value');
  return { kind: 'send', templateName: rule.template_name, templateLanguage: rule.template_language, params, contactPhone: `+${digits}`,
    configId: config.id, wabaId: config.waba_id ?? null };
}

/** Handler for indiamart.lead_followup, payload { accountId, leadId }. Runs inside the job's tenant scope; a repeat never sends twice. */
export async function handleIndiamartFollowupJob(accountId: string, payload: Record<string, unknown>,
  attempt?: { attempts: number; maxAttempts: number }): Promise<void> {
  const leadId = typeof payload.leadId === 'string' && UUID.test(payload.leadId) ? payload.leadId.toLowerCase() : null;
  if (!leadId) throw new Error('Invalid job identifier');
  try {
    await sendIndiamartFollowup(accountId, leadId);
  } catch (error) {
    // No attempt left: the enquiry must not show "waiting" for ever. The error may have come after the send, so an intent decides.
    if (attempt && attempt.attempts >= attempt.maxAttempts && !(error instanceof UncertainDispatchError)) {
      await withTenant({ accountId, role: 'owner' }, async (tx) => {
        const { status, reason } = await intentOutcomeTx(tx, accountId, leadId) ?? { status: 'failed' as const, reason: 'error' as const };
        await settleTx(tx, accountId, leadId, status, reason, null);
      }, getWorkerPrisma()).catch(() => undefined); // the first error is the one to report
    }
    throw error;
  }
}

async function sendIndiamartFollowup(accountId: string, leadId: string): Promise<void> {
  const plan = await withTenant({ accountId, role: 'owner' }, (tx) => planTx(tx, accountId, leadId), getWorkerPrisma());
  if (plan.kind === 'noop') return;
  const usedTemplate = plan.kind === 'send' ? plan.templateName : null;
  const settle = (status: Settled['status'], reason: IndiamartFollowupReason | null) =>
    withTenant({ accountId, role: 'owner' }, (tx) => settleTx(tx, accountId, leadId, status, reason, usedTemplate), getWorkerPrisma());
  if (plan.kind === 'settle') {
    await settle(plan.status, plan.reason);
    // Same as a first unclear attempt: the job fails and an admin decides.
    if (plan.status === 'unclear') throw new UncertainDispatchError();
    return;
  }

  const db = createAdminClient({ accountId, role: 'owner' });
  // What Meta would never see is refused here, before an outbound intent exists.
  const template = await resolveTemplateRow(db, accountId, plan.templateName, plan.templateLanguage);
  if (!template.row) return settle('failed', 'template_not_found');
  try {
    if (templateSendRefusal(template.row, 'automation') || automationTemplateRefusal(template.row)) return settle('failed', 'template_refused');
    assertTemplateOnNumber(template.row, { waba_id: plan.wabaId });
  } catch {
    return settle('failed', 'template_refused');
  }
  const { conversationId, contactId } = await resolveConversationByPhone(db, accountId, plan.contactPhone, null, { whatsappConfigId: plan.configId });
  if (await botRepliesPaused(accountId, conversationId)) return settle('skipped', 'bot_paused');
  const userId = await resolveAuditUserId(db, accountId);
  try {
    await dispatchOnce(accountId, indiamartIntentKey(leadId), () => engineSendTemplate({
      accountId, userId, conversationId, contactId,
      templateName: plan.templateName,
      language: template.language,
      params: plan.params,
      bodyValuesOnly: true,
    }));
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      await settle('unclear', 'outcome_unknown');
      throw error;
    }
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) return settle('failed', 'provider_rejected');
    if (isConsentSuppressed(error)) return settle('skipped', suppressedReason(error, 'contact_opted_out'));
    // Meta was never called, and the intent is already 'failed': a retry could only blame Meta.
    if (refusedBeforeProvider(error)) return settle('failed', error instanceof NoNumberError ? 'number_unavailable' : 'error');
    throw error;
  }
  await settle('sent', null);
}
