// Lead form auto-reply (ie-d): when somebody fills in a Meta lead form, one approved WhatsApp template goes to the number
// they typed, once per lead. leads.ts queues it (lead-followup-queue.ts) in the transaction that stores the lead.
//
// Consent is the admin's recorded confirmation, per form, that its wording says WhatsApp messages will follow (a database
// check refuses a live rule without it). The lead is still never opted in to anything, and a blocked or opted-out contact
// gets nothing. This is a normal paid template: a lead form is not a click-to-WhatsApp ad, so no free window applies.
// The send goes through dispatchOnce, so an unclear outcome is listed under Settings > Needs review and never sent again
// by itself. Rows and logs hold ids and codes only.
//
// A workspace sends at most its daily limit (default 200, its own time zone, all forms together). A lead over the limit is
// 'skipped' with 'daily_limit' and is never messaged later by itself: staff answer it by hand.
import { z } from 'zod';
import { workspaceTimezone } from '@/lib/analytics/range';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { automationTemplateRefusal } from '@/lib/automations/template-check';
import { requireFeature } from '@/lib/billing/entitlements';
import { planIncludes } from '@/lib/billing/feature-gate';
import { isSuspended } from '@/lib/billing/suspension';
import { isVariableMap } from '@/lib/commerce/variable-map';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { listRuleTemplates, type RuleTemplateDto } from '@/lib/integrations/shopify/rules';
import { dispatchOnce, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { notifyAdsAlert } from '@/lib/notifications/emit';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { isConsentSuppressed, suppressedReason } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { assertTemplateOnNumber } from '@/lib/whatsapp/sender-config';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';
import { metaAdsConfig } from './config';
import { loadActiveConnectionTx } from './connection';
import type { MetaLeadField } from './graph';
import { adLeadFollowupEnabled } from './lead-followup-flag';
import {
  LEAD_FOLLOWUP_DAILY_LIMIT_DEFAULT, LEAD_FOLLOWUP_DAILY_LIMIT_MAX, LEAD_FOLLOWUP_DAILY_LIMIT_MIN, LEAD_FOLLOWUP_MAX_AGE_MS, LEAD_TEMPLATE_FIELDS,
  leadFollowupIntentKey, type LeadTemplateField,
} from './lead-followup-queue';
import { leadIdentity, type LeadFollowupStatus } from './leads';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = new Set<string>(LEAD_TEMPLATE_FIELDS);

/** Why nothing went out, or why the outcome is not known. Each has a text under Ads.leads.followup.reason. */
export type LeadFollowupReason =
  | 'lead_too_old' | 'disabled' | 'lead_erased' | 'workspace_suspended' | 'plan_locked' | 'connection_changed' | 'no_rule' | 'rule_disabled' | 'no_consent'
  | 'no_phone' | 'contact_missing' | 'contact_blocked' | 'contact_opted_out' | 'marketing_off' | 'recent_followup' | 'missing_value' | 'bot_paused'
  | 'number_unavailable' | 'template_not_found' | 'template_refused' | 'provider_rejected' | 'outcome_unknown' | 'daily_limit' | 'error';

export interface LeadValues {
  fields: MetaLeadField[];
  formName: string | null;
  adName: string | null;
  campaignName: string | null;
}

/** The template's body values in order, or null when one is empty or not mapped. A field we do not know counts as not mapped. */
export function resolveLeadVariables(variableMap: unknown, lead: LeadValues): string[] | null {
  if (!isVariableMap(variableMap)) return null;
  const { name, email } = leadIdentity(lead.fields);
  const values: Record<LeadTemplateField, string | null> = {
    full_name: name,
    first_name: lead.fields.find((f) => f.name.toLowerCase() === 'first_name')?.values[0]?.trim() || name?.split(/\s+/)[0] || null,
    email, form_name: lead.formName, ad_name: lead.adName, campaign_name: lead.campaignName,
  };
  const known = Object.entries(variableMap).filter(([, field]) => FIELDS.has(field));
  const count = Math.max(0, ...known.map(([index]) => Number(index)));
  const out: string[] = [];
  for (let i = 1; i <= count; i++) {
    const field = variableMap[String(i)] as LeadTemplateField | undefined;
    // Meta refuses line breaks and long runs of spaces in a template value.
    const text = ((field && values[field]) ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    out.push(text.slice(0, 1000));
  }
  return out;
}

// ---------------------------------------------------------------- the job

type RuleRow = {
  enabled: boolean; template_name: string; template_language: string | null; whatsapp_config_id: string | null;
  variable_map: unknown; consent_confirmed_at: Date | null;
};
type LeadRow = {
  status: string; connection_id: string; form_id: string | null; form_name: string | null; ad_name: string | null; campaign_name: string | null;
  field_data: MetaLeadField[]; contact_id: string | null; lead_created_at: Date | null;
};
type Settled = { kind: 'settle'; status: Exclude<LeadFollowupStatus, 'queued'>; reason: LeadFollowupReason | null };
type Plan = Settled | { kind: 'noop' }
  | { kind: 'send'; rule: RuleRow; params: string[]; contactPhone: string; configId: string; wabaId: string | null };

/** Records the result. 'sent', 'skipped' and 'failed' are final: a slower second worker never overwrites them. Only our own
 * 'error' stays open, so the job can be queued again once the cause is fixed. */
async function settleTx(tx: TenantTransaction, accountId: string, leadId: string, status: Settled['status'], reason: LeadFollowupReason | null,
  templateName: string | null): Promise<void> {
  await tx.$executeRaw`UPDATE meta_lead_followups
    SET status=${status}, reason=${reason}, template_name=COALESCE(${templateName}::text, template_name), settled_at=now()
    WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid AND (status IN ('queued','unclear') OR reason='error')`;
}

/** What an earlier attempt's outbound intent says happened; null when no send was ever claimed. */
async function intentOutcomeTx(tx: TenantTransaction, accountId: string, leadId: string): Promise<Settled | null> {
  const [intent] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${leadFollowupIntentKey(leadId)}`}`;
  if (!intent) return null;
  if (intent.status === 'accepted') return { kind: 'settle', status: 'sent', reason: null };
  if (intent.status === 'failed') return { kind: 'settle', status: 'failed', reason: 'provider_rejected' };
  return { kind: 'settle', status: 'unclear', reason: 'outcome_unknown' };
}

async function planTx(tx: TenantTransaction, accountId: string, leadId: string, planAllows: boolean): Promise<Plan> {
  const skip = (reason: LeadFollowupReason): Settled => ({ kind: 'settle', status: 'skipped', reason });
  const fail = (reason: LeadFollowupReason): Settled => ({ kind: 'settle', status: 'failed', reason });
  const [followup] = await tx.$queryRaw<{ status: LeadFollowupStatus; reason: string | null }[]>`
    SELECT status, reason FROM meta_lead_followups WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid`;
  if (!followup || (followup.status !== 'queued' && followup.status !== 'unclear' && followup.reason !== 'error')) return { kind: 'noop' };
  // An earlier attempt already claimed the send: its intent decides the outcome, never a fresh plan.
  const outcome = await intentOutcomeTx(tx, accountId, leadId);
  if (outcome) return outcome;
  // Unclear without an intent: an admin chose "Send again" in Needs review, however old the lead is by now.
  const sendAgain = followup.status === 'unclear';

  if (!adLeadFollowupEnabled() || !metaAdsConfig()) return skip('disabled');
  const [lead] = await tx.$queryRaw<LeadRow[]>`
    SELECT l.status, l.connection_id::text AS connection_id, l.form_id, f.name AS form_name, l.ad_name, l.campaign_name, l.field_data,
      l.contact_id::text AS contact_id, l.lead_created_at
    FROM meta_leads l LEFT JOIN meta_lead_forms f ON f.account_id=l.account_id AND f.form_id=l.form_id
    WHERE l.account_id=${accountId}::uuid AND l.id=${leadId}::uuid`;
  if (!lead || lead.status === 'erased') return skip('lead_erased');
  // Checked before the send is claimed: the sender would refuse it inside the intent, which then reads as unclear.
  if (await isSuspended(tx, accountId)) return skip('workspace_suspended');
  if (!planAllows) return skip('plan_locked');
  // A lead of another ad account (the workspace reconnected since) is never answered.
  if ((await loadActiveConnectionTx(tx, accountId))?.id !== lead.connection_id) return skip('connection_changed');
  const [rule] = await tx.$queryRaw<RuleRow[]>`
    SELECT enabled, template_name, template_language, whatsapp_config_id::text AS whatsapp_config_id, variable_map, consent_confirmed_at
    FROM meta_lead_followup_rules WHERE account_id=${accountId}::uuid AND form_id=${lead.form_id}`;
  if (!rule) return skip('no_rule');
  if (!rule.enabled) return skip('rule_disabled');
  if (!rule.consent_confirmed_at) return skip('no_consent');
  if (!sendAgain && (!lead.lead_created_at || Date.now() - lead.lead_created_at.getTime() > LEAD_FOLLOWUP_MAX_AGE_MS)) return skip('lead_too_old');
  if (!lead.contact_id) return skip('no_phone');
  const [contact] = await tx.$queryRaw<{ phone: string | null; blocked_at: Date | null; opted_out_at: Date | null }[]>`
    SELECT phone, blocked_at, opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${lead.contact_id}::uuid`;
  if (!contact) return skip('contact_missing');
  if (contact.blocked_at) return skip('contact_blocked');
  if (contact.opted_out_at) return skip('contact_opted_out');
  // Best effort (no lock): somebody who fills in two forms, or one form twice, hears from us once a day.
  const recent = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM meta_leads l JOIN meta_lead_followups x ON x.account_id=l.account_id AND x.lead_id=l.id
    WHERE l.account_id=${accountId}::uuid AND l.contact_id=${lead.contact_id}::uuid AND l.id<>${leadId}::uuid
      AND x.status IN ('sent','unclear') AND x.settled_at > now() - interval '24 hours' LIMIT 1`;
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
  const params = resolveLeadVariables(rule.variable_map,
    { fields: lead.field_data, formName: lead.form_name, adName: lead.ad_name, campaignName: lead.campaign_name });
  if (!params) return skip('missing_value');
  return { kind: 'send', rule, params, contactPhone: `+${digits}`, configId: config.id, wabaId: config.waba_id ?? null };
}

/** The workspace's daily limit; the default when nobody changed it. */
export async function leadFollowupDailyLimitTx(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ daily_limit: number }[]>`
    SELECT daily_limit FROM meta_lead_followup_settings WHERE account_id=${accountId}::uuid`;
  return row?.daily_limit ?? LEAD_FOLLOWUP_DAILY_LIMIT_DEFAULT;
}

/** Today's claims against the limit. The day comes from the database clock, the one that stamps the claims. */
async function dailyUsageTx(tx: TenantTransaction, accountId: string): Promise<{ limit: number; used: number; day: string }> {
  const zone = await workspaceTimezone(tx, accountId);
  const limit = await leadFollowupDailyLimitTx(tx, accountId);
  const [{ used, day }] = await tx.$queryRaw<{ used: number; day: string }[]>`
    SELECT count(*)::int AS used, (now() AT TIME ZONE ${zone}::text)::date::text AS day FROM meta_lead_followups
    WHERE account_id=${accountId}::uuid
      AND send_claimed_at >= (date_trunc('day', now() AT TIME ZONE ${zone}::text) AT TIME ZONE ${zone}::text)`;
  return { limit, used, day };
}

/**
 * Takes the lead's place in today's limit, right before the send. The lock makes the count and the claim one step for all
 * jobs of the workspace, so parallel jobs can not pass the limit. A claim counts whatever became of the send, and a lead
 * keeps its first one, so a retried job is not counted or refused again. An admin's "Send again" (unclear) is never refused;
 * without an earlier claim it takes a place now. 'limit': settled here.
 */
async function claimDailySendTx(tx: TenantTransaction, accountId: string, leadId: string, templateName: string): Promise<'ok' | 'limit' | 'gone'> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ad-lead-daily:${accountId}`}, 0))`;
  const [row] = await tx.$queryRaw<{ status: LeadFollowupStatus; reason: string | null; send_claimed_at: Date | null }[]>`
    SELECT status, reason, send_claimed_at FROM meta_lead_followups
    WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid FOR UPDATE`;
  if (!row || (row.status !== 'queued' && row.status !== 'unclear' && row.reason !== 'error')) return 'gone';
  if (row.send_claimed_at) return 'ok';
  const { limit, used, day } = await dailyUsageTx(tx, accountId);
  if (used >= limit && row.status !== 'unclear') {
    await settleTx(tx, accountId, leadId, 'skipped', 'daily_limit', templateName);
    await notifyAdsAlert(tx, accountId, {
      title: "Ad lead auto-replies reached today's limit",
      body: `The daily limit of ${limit} automatic replies to ad leads was reached. Leads that come in for the rest of today are not messaged automatically and will not be messaged later. Answer them from Ads > Leads, or raise the limit in a form's auto-reply settings.`,
      // With the limit: a raised limit that is reached again the same day is told again.
      dedupeKey: `ad-lead-daily-limit:${day}:${limit}`,
    });
    return 'limit';
  }
  await tx.$executeRaw`UPDATE meta_lead_followups SET send_claimed_at=now() WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid`;
  return 'ok';
}

/** Handler for meta.lead_followup, payload { leadId }. Runs inside the job's tenant scope; a repeat never sends twice. */
export async function handleLeadFollowupJob(accountId: string, payload: Record<string, unknown>,
  attempt?: { attempts: number; maxAttempts: number }): Promise<void> {
  const leadId = typeof payload.leadId === 'string' && UUID.test(payload.leadId) ? payload.leadId.toLowerCase() : null;
  if (!leadId) throw new Error('Invalid job identifier');
  try {
    await sendLeadFollowup(accountId, leadId);
  } catch (error) {
    // No attempt left: the lead must not show "queued" for ever. The error may have come after the send, so an intent decides.
    if (attempt && attempt.attempts >= attempt.maxAttempts && !(error instanceof UncertainDispatchError)) {
      await withTenant({ accountId, role: 'owner' }, async (tx) => {
        const { status, reason } = await intentOutcomeTx(tx, accountId, leadId) ?? { status: 'failed' as const, reason: 'error' as const };
        await settleTx(tx, accountId, leadId, status, reason, null);
      }, getWorkerPrisma()).catch(() => undefined); // the first error is the one to report
    }
    throw error;
  }
}

async function sendLeadFollowup(accountId: string, leadId: string): Promise<void> {
  const planAllows = await planIncludes(accountId, 'meta_ads');
  const plan = await withTenant({ accountId, role: 'owner' }, (tx) => planTx(tx, accountId, leadId, planAllows), getWorkerPrisma());
  if (plan.kind === 'noop') return;
  const templateName = plan.kind === 'send' ? plan.rule.template_name : null;
  const settle = (status: Settled['status'], reason: LeadFollowupReason | null) =>
    withTenant({ accountId, role: 'owner' }, (tx) => settleTx(tx, accountId, leadId, status, reason, templateName), getWorkerPrisma());
  if (plan.kind === 'settle') {
    await settle(plan.status, plan.reason);
    // Same as a first unclear attempt: the job fails and an admin decides.
    if (plan.status === 'unclear') throw new UncertainDispatchError();
    return;
  }

  const { rule } = plan;
  const db = createAdminClient({ accountId, role: 'owner' });
  // What Meta would never see is refused here, before an outbound intent exists.
  const template = await resolveTemplateRow(db, accountId, rule.template_name, rule.template_language);
  if (!template.row) return settle('failed', 'template_not_found');
  try {
    if (templateSendRefusal(template.row, 'automation') || automationTemplateRefusal(template.row)) return settle('failed', 'template_refused');
    assertTemplateOnNumber(template.row, { waba_id: plan.wabaId });
  } catch {
    return settle('failed', 'template_refused');
  }
  const claimPlace = () => withTenant({ accountId, role: 'owner' }, (tx) => claimDailySendTx(tx, accountId, leadId, rule.template_name), getWorkerPrisma());
  // A first look without the lock: once the limit is reached, a flood of leads must not each open an empty conversation.
  const full = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const { limit, used } = await dailyUsageTx(tx, accountId);
    return used >= limit;
  }, getWorkerPrisma());
  if (full && (await claimPlace()) !== 'ok') return;
  const { conversationId, contactId } = await resolveConversationByPhone(db, accountId, plan.contactPhone, null, { whatsappConfigId: plan.configId });
  if (await botRepliesPaused(accountId, conversationId)) return settle('skipped', 'bot_paused');
  const userId = await resolveAuditUserId(db, accountId);
  if ((await claimPlace()) !== 'ok') return;
  try {
    await dispatchOnce(accountId, leadFollowupIntentKey(leadId), () => engineSendTemplate({
      accountId, userId, conversationId, contactId,
      templateName: rule.template_name,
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

// ---------------------------------------------------------------- rules (settings)

export interface LeadFollowupRuleDto {
  formId: string;
  enabled: boolean;
  templateName: string;
  templateLanguage: string | null;
  whatsappConfigId: string | null;
  variableMap: Record<string, string>;
  consentConfirmedAt: string | null;
}

export interface LeadFollowupSettings {
  rules: LeadFollowupRuleDto[];
  templates: RuleTemplateDto[];
  fields: readonly string[];
  /** For all forms of the workspace together. */
  dailyLimit: number;
}

export const LeadFollowupRuleBody = z.object({
  formId: z.string().regex(/^\d{1,32}$/),
  enabled: z.boolean(),
  templateName: z.string().regex(/^[a-z0-9_]{1,512}$/),
  templateLanguage: z.string().trim().max(15).nullable().optional(),
  whatsappConfigId: z.string().uuid().nullable().optional(),
  variableMap: z.record(z.string(), z.string()).refine((m) => isVariableMap(m) && Object.values(m).every((f) => FIELDS.has(f))),
  consentConfirmed: z.boolean(),
  dailyLimit: z.number().int().min(LEAD_FOLLOWUP_DAILY_LIMIT_MIN).max(LEAD_FOLLOWUP_DAILY_LIMIT_MAX).optional(),
}).refine((rule) => !rule.enabled || rule.consentConfirmed, { message: 'consent_required', path: ['consentConfirmed'] });
export type LeadFollowupRuleInput = z.infer<typeof LeadFollowupRuleBody>;

export type LeadFollowupRuleErrorCode =
  | 'form_not_found' | 'template_not_found' | 'template_not_on_number' | 'number_not_found' | 'template_refused' | 'variables_invalid';
export class LeadFollowupRuleError extends Error {
  constructor(public readonly code: LeadFollowupRuleErrorCode) {
    super(code);
    this.name = 'LeadFollowupRuleError';
  }
}

export async function listLeadFollowupRules(tx: TenantTransaction, accountId: string): Promise<LeadFollowupRuleDto[]> {
  const rows = await tx.$queryRaw<(RuleRow & { form_id: string })[]>`
    SELECT form_id, enabled, template_name, template_language, whatsapp_config_id::text AS whatsapp_config_id, variable_map, consent_confirmed_at
    FROM meta_lead_followup_rules WHERE account_id=${accountId}::uuid ORDER BY form_id`;
  return rows.map((row) => ({
    formId: row.form_id,
    enabled: row.enabled,
    templateName: row.template_name,
    templateLanguage: row.template_language,
    whatsappConfigId: row.whatsapp_config_id,
    variableMap: isVariableMap(row.variable_map) ? row.variable_map : {},
    consentConfirmedAt: row.consent_confirmed_at?.toISOString() ?? null,
  }));
}

export async function leadFollowupSettings(tx: TenantTransaction, accountId: string): Promise<LeadFollowupSettings> {
  return {
    rules: await listLeadFollowupRules(tx, accountId), templates: await listRuleTemplates(tx, accountId), fields: LEAD_TEMPLATE_FIELDS,
    dailyLimit: await leadFollowupDailyLimitTx(tx, accountId),
  };
}

type Actor = { accountId: string; userId: string };
type TemplateRow = NonNullable<Parameters<typeof automationTemplateRefusal>[0]> & { waba_id: string | null };

/** Creates or replaces one form's rule, and the workspace's daily limit when given. Admin only (RLS). */
export async function saveLeadFollowupRule(tx: TenantTransaction, { accountId, userId }: Actor, input: LeadFollowupRuleInput): Promise<LeadFollowupRuleDto> {
  await requireFeature(tx, accountId, 'meta_ads');
  const form = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM meta_lead_forms WHERE account_id=${accountId}::uuid AND form_id=${input.formId}
    UNION ALL SELECT 1 FROM meta_leads WHERE account_id=${accountId}::uuid AND form_id=${input.formId} LIMIT 1`;
  if (!form.length) throw new LeadFollowupRuleError('form_not_found');

  const language = input.templateLanguage || null;
  const configId = input.whatsappConfigId || null;
  let templates = await tx.$queryRaw<TemplateRow[]>`
    SELECT waba_id, body_text, header_type, header_content, buttons, template_kind, cards, lto FROM message_templates
    WHERE account_id=${accountId}::uuid AND name=${input.templateName} AND upper(status)='APPROVED'
      AND (${language}::text IS NULL OR lower(language)=lower(${language}::text))`;
  if (!templates.length) throw new LeadFollowupRuleError('template_not_found');
  if (configId) {
    const [number] = await tx.$queryRaw<{ waba_id: string | null }[]>`
      SELECT waba_id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND id=${configId}::uuid`;
    if (!number) throw new LeadFollowupRuleError('number_not_found');
    if (number.waba_id) templates = templates.filter((t) => !t.waba_id || t.waba_id === number.waba_id);
    if (!templates.length) throw new LeadFollowupRuleError('template_not_on_number');
  }
  // Every stored version the send could pick must be sendable with these values.
  if (templates.some((t) => automationTemplateRefusal(t))) throw new LeadFollowupRuleError('template_refused');
  const mapped = Object.keys(input.variableMap).length;
  for (const { body_text } of templates) {
    const count = Math.max(0, ...[...(body_text ?? '').matchAll(/\{\{\s*(\d{1,2})\s*\}\}/g)].map((m) => Number(m[1])));
    if (mapped !== count || Array.from({ length: count }, (_, i) => String(i + 1)).some((n) => !input.variableMap[n]))
      throw new LeadFollowupRuleError('variables_invalid');
  }

  const consent = input.consentConfirmed;
  const enabled = input.enabled && consent;
  await tx.$executeRaw`
    INSERT INTO meta_lead_followup_rules AS r(account_id,form_id,enabled,template_name,template_language,whatsapp_config_id,variable_map,
      consent_confirmed_at,consent_confirmed_by,enabled_at)
    VALUES(${accountId}::uuid,${input.formId},${enabled},${input.templateName},${language},${configId}::uuid,${JSON.stringify(input.variableMap)}::jsonb,
      CASE WHEN ${consent} THEN now() END, CASE WHEN ${consent} THEN ${userId}::uuid END, CASE WHEN ${enabled} THEN now() END)
    ON CONFLICT(account_id,form_id) DO UPDATE SET enabled=EXCLUDED.enabled, template_name=EXCLUDED.template_name,
      template_language=EXCLUDED.template_language, whatsapp_config_id=EXCLUDED.whatsapp_config_id, variable_map=EXCLUDED.variable_map,
      -- The first confirmation stands (who and when) until the box is unticked.
      consent_confirmed_at=CASE WHEN ${consent} THEN COALESCE(r.consent_confirmed_at, now()) END,
      consent_confirmed_by=CASE WHEN ${consent} THEN CASE WHEN r.consent_confirmed_at IS NULL THEN EXCLUDED.consent_confirmed_by ELSE r.consent_confirmed_by END END,
      -- Leads from before the rule was (last) switched on are never messaged.
      enabled_at=CASE WHEN EXCLUDED.enabled AND NOT r.enabled THEN now() ELSE r.enabled_at END,
      updated_at=now()`;
  const { dailyLimit } = input;
  if (dailyLimit !== undefined) await tx.$executeRaw`
    INSERT INTO meta_lead_followup_settings(account_id,daily_limit,updated_by) VALUES(${accountId}::uuid,${dailyLimit},${userId}::uuid)
    ON CONFLICT(account_id) DO UPDATE SET daily_limit=EXCLUDED.daily_limit, updated_by=EXCLUDED.updated_by, updated_at=now()`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,${userId}::uuid,'meta_leads.followup_rule',${input.formId},${JSON.stringify({ formId: input.formId, enabled, consent, dailyLimit })}::jsonb)`;
  const saved = (await listLeadFollowupRules(tx, accountId)).find((rule) => rule.formId === input.formId);
  if (!saved) throw new Error('Rule was not saved');
  return saved;
}

/** Removes one form's rule; a job already queued settles 'no_rule'. False when there was none. */
export async function deleteLeadFollowupRule(tx: TenantTransaction, { accountId, userId }: Actor, formId: string): Promise<boolean> {
  const deleted = await tx.$executeRaw`DELETE FROM meta_lead_followup_rules WHERE account_id=${accountId}::uuid AND form_id=${formId}`;
  if (!deleted) return false;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,${userId}::uuid,'meta_leads.followup_rule_delete',${formId},${JSON.stringify({ formId })}::jsonb)`;
  return true;
}
