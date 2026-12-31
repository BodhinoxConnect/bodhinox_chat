import { Prisma } from '@prisma/client';

import { COMMERCE_EVENTS, COMMERCE_SOURCES, isVariableMap, ruleBackupIsMarketing, templateCategory, type CommerceEventName, type CommerceSource } from '@/lib/commerce/event-rules';
import { stopSourceFollowupsTx } from '@/lib/commerce/event-followups';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { appOrigin } from '@/lib/auth/csrf';
import { PAYLOAD_FIELD, STOP_LINK_FIELD } from '@/lib/commerce/variable-map';
import type { FallbackRule } from '@/lib/fallback/rule';
import { FallbackSaveError, parentFallbackToStore, parseParentFallback, publicFallback, type FallbackInput } from '@/lib/fallback/save';
import { smsCampaignsEnabled } from '@/lib/sms/config';
import type { SmsVariable } from '@/lib/sms/types';
import { WOO_CART_LIMITS, wooCartEnabled } from '@/lib/integrations/woocommerce/cart-config';

/**
 * Store event → WhatsApp or SMS template rules (table commerce_event_rules), shared by
 * every store integration's settings (WooCommerce, Shopify). `tx` is an
 * app-role tenant transaction; RLS lets members read and only admins write.
 */

export interface CommerceRulePublic {
  id: string;
  source: CommerceSource;
  event: CommerceEventName;
  enabled: boolean;
  template_name: string;
  template_language: string | null;
  whatsapp_config_id: string | null;
  delay_minutes: number;
  variable_map: Record<string, string>;
  /** Set: the notice goes by SMS with this DLT template instead of WhatsApp (v2.3-b); template_name is then that template's name. */
  sms_template_id: string | null;
  /** The backup SMS of a WhatsApp notice (v2.3-d). */
  fallback: ReturnType<typeof publicFallback>;
  updated_at: string;
}

export type CommerceRuleErrorCode =
  | 'source_invalid' | 'event_invalid' | 'template_invalid' | 'language_invalid'
  | 'number_invalid' | 'delay_invalid' | 'delay_too_short' | 'variables_invalid'
  | 'sms_off' | 'sms_template_invalid' | 'sms_variables_invalid' | 'sms_stop_link_host';

export class CommerceRuleInputError extends Error {
  constructor(public readonly code: CommerceRuleErrorCode) {
    super(code);
    this.name = 'CommerceRuleInputError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCommerceSource(v: unknown): v is CommerceSource {
  return typeof v === 'string' && (COMMERCE_SOURCES as readonly string[]).includes(v);
}
export function isCommerceEvent(v: unknown): v is CommerceEventName {
  return typeof v === 'string' && (COMMERCE_EVENTS as readonly string[]).includes(v);
}

const select = {
  id: true, source: true, event: true, enabled: true, template_name: true, template_language: true,
  whatsapp_config_id: true, delay_minutes: true, variable_map: true, sms_template_id: true, fallback_rule: true, updated_at: true,
} as const;

type Row = Prisma.commerce_event_rulesGetPayload<{ select: typeof select }>;
const toPublic = ({ fallback_rule, ...r }: Row): CommerceRulePublic => ({
  ...r,
  fallback: publicFallback(fallback_rule),
  source: r.source as CommerceSource,
  event: r.event as CommerceEventName,
  variable_map: isVariableMap(r.variable_map) ? r.variable_map : {},
  updated_at: r.updated_at.toISOString(),
});

export async function listCommerceRules(tx: TenantTransaction, accountId: string, source: CommerceSource): Promise<CommerceRulePublic[]> {
  const rows = await tx.commerce_event_rules.findMany({ where: { account_id: accountId, source }, select, orderBy: { event: 'asc' } });
  return rows.map(toPublic);
}

export interface CommerceRuleInput {
  source: CommerceSource;
  event: CommerceEventName;
  enabled: boolean;
  templateName: string;
  templateLanguage: string | null;
  whatsappConfigId: string | null;
  delayMinutes: number;
  variableMap: Record<string, string>;
  smsTemplateId: string | null;
  /** undefined keeps the stored one (v2.3-d). */
  fallback?: FallbackInput | null;
}

/**
 * Validates a browser body into a rule; throws CommerceRuleInputError with a code the UI translates. An abandoned
 * WooCommerce cart needs WOOCOMMERCE_CART_ENABLED and a delay long enough for a shopper to finish the checkout.
 */
export function parseCommerceRuleInput(body: unknown, opts: { wooCart: boolean } = { wooCart: wooCartEnabled() }): CommerceRuleInput {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  if (!isCommerceSource(b.source)) throw new CommerceRuleInputError('source_invalid');
  if (!isCommerceEvent(b.event)) throw new CommerceRuleInputError('event_invalid');
  const wooCart = b.source === 'woocommerce' && b.event === 'checkout_abandoned';
  if (wooCart && !opts.wooCart) throw new CommerceRuleInputError('event_invalid');
  const sms = b.smsTemplateId === null || b.smsTemplateId === undefined ? null : b.smsTemplateId;
  if (sms !== null && (typeof sms !== 'string' || !UUID.test(sms))) throw new CommerceRuleInputError('sms_template_invalid');
  const templateName = typeof b.templateName === 'string' ? b.templateName.trim() : '';
  if (sms === null && !/^[a-z0-9_]{1,512}$/.test(templateName)) throw new CommerceRuleInputError('template_invalid');
  const lang = b.templateLanguage === null || b.templateLanguage === undefined || b.templateLanguage === '' ? null : b.templateLanguage;
  if (lang !== null && (typeof lang !== 'string' || !/^[A-Za-z]{2,3}(_[A-Za-z0-9]{2,8})?$/.test(lang))) throw new CommerceRuleInputError('language_invalid');
  const number = b.whatsappConfigId === null || b.whatsappConfigId === undefined || b.whatsappConfigId === '' ? null : b.whatsappConfigId;
  if (number !== null && (typeof number !== 'string' || !UUID.test(number))) throw new CommerceRuleInputError('number_invalid');
  const delay = b.delayMinutes === undefined ? 0 : b.delayMinutes;
  if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < 0 || delay > 10080) throw new CommerceRuleInputError('delay_invalid');
  if (wooCart && delay < WOO_CART_LIMITS.minDelayMinutes) throw new CommerceRuleInputError('delay_too_short');
  const map = b.variableMap === undefined ? {} : b.variableMap;
  if (!isVariableMap(map)) throw new CommerceRuleInputError('variables_invalid');
  return {
    source: b.source, event: b.event, enabled: b.enabled === true, templateName, templateLanguage: lang as string | null,
    whatsappConfigId: number as string | null, delayMinutes: delay, variableMap: map, smsTemplateId: sms,
    fallback: parseParentFallback(b.fallback, 'store_rule', (field) => PAYLOAD_FIELD.test(field)),
  };
}

/**
 * Checks the SMS template of a rule and returns its name, which the rule keeps as template_name. The workspace's own, live, tested, not for
 * one-time codes, with a value for every variable, and for an abandoned checkout a promotional one, so that the SMS consent and hours apply. A rule that already has this template may always be switched off; a new choice needs the switch.
 */
export async function checkRuleSms(tx: TenantTransaction, accountId: string, source: CommerceSource, rule: { event: CommerceEventName; enabled: boolean; smsTemplateId: string; variableMap: Record<string, string> }): Promise<string> {
  const [row] = await tx.$queryRaw<{ name: string; variables: SmsVariable[]; url_host: string | null; usable: boolean; kept: boolean }[]>`
    SELECT t.name, t.variables, t.url_host, t.archived_at IS NULL AND t.tested_at IS NOT NULL AND NOT t.is_code
        AND (${rule.event}<>'checkout_abandoned' OR t.category='promotional') AS usable,
      EXISTS (SELECT 1 FROM commerce_event_rules r WHERE r.account_id=t.account_id AND r.source=${source} AND r.event=${rule.event} AND r.sms_template_id=t.id) AS kept
    FROM sms_templates t WHERE t.account_id=${accountId}::uuid AND t.id=${rule.smsTemplateId}::uuid`;
  if (!row) throw new CommerceRuleInputError('sms_template_invalid');
  if (row.kept && !rule.enabled) return row.name;
  if (!row.kept && !smsCampaignsEnabled()) throw new CommerceRuleInputError('sms_off');
  if (!row.usable) throw new CommerceRuleInputError('sms_template_invalid');
  row.variables.forEach((v, i) => {
    const field = rule.variableMap[String(i + 1)];
    if (!field || (field === STOP_LINK_FIELD && v.tag !== 'url')) throw new CommerceRuleInputError('sms_variables_invalid');
    if (field === STOP_LINK_FIELD && row.url_host !== new URL(appOrigin()).hostname) throw new CommerceRuleInputError('sms_stop_link_host');
  });
  return row.name;
}

/** The fallback_rule to write with a rule (v2.3-d); undefined leaves the column. A notice that goes by SMS itself has no backup. */
export async function ruleFallbackToStore(tx: TenantTransaction, accountId: string, source: CommerceSource, rule: { event: CommerceEventName; enabled: boolean;
  template: { name: string; language: string | null } | null; fallback?: FallbackInput | null }): Promise<FallbackRule | null | undefined> {
  if (!rule.template) {
    if (rule.fallback) throw new FallbackSaveError('invalid_rule');
    return null;
  }
  if (!rule.fallback) return rule.fallback;
  const [row] = await tx.$queryRaw<{ stored: unknown }[]>`SELECT fallback_rule AS stored FROM commerce_event_rules WHERE account_id=${accountId}::uuid AND source=${source} AND event=${rule.event}`;
  const marketing = ruleBackupIsMarketing(rule.event, await templateCategory(tx, accountId, rule.template.name, rule.template.language));
  return parentFallbackToStore(tx, accountId, rule.fallback, { stored: row?.stored, enabled: rule.enabled, marketing });
}

/** Creates or replaces the account's rule for (source, event). Admin only (RLS). */
export async function saveCommerceRule(tx: TenantTransaction, accountId: string, input: CommerceRuleInput): Promise<CommerceRulePublic> {
  if (input.whatsappConfigId) {
    const found = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM whatsapp_config WHERE id=${input.whatsappConfigId}::uuid AND account_id=${accountId}::uuid`;
    if (!found.length) throw new CommerceRuleInputError('number_invalid');
  }
  const smsName = input.smsTemplateId ? await checkRuleSms(tx, accountId, input.source, { ...input, smsTemplateId: input.smsTemplateId }) : null;
  const fallback = await ruleFallbackToStore(tx, accountId, input.source, { event: input.event, enabled: input.enabled, fallback: input.fallback,
    template: smsName === null ? { name: input.templateName, language: input.templateLanguage } : null });
  const data = {
    enabled: input.enabled,
    template_name: smsName ?? input.templateName,
    template_language: smsName === null ? input.templateLanguage : null,
    sms_template_id: input.smsTemplateId,
    whatsapp_config_id: input.whatsappConfigId,
    delay_minutes: input.delayMinutes,
    variable_map: input.variableMap,
    fallback_rule: fallback === null ? Prisma.DbNull : fallback,
  };
  const row = await tx.commerce_event_rules.upsert({
    where: { account_id_source_event: { account_id: accountId, source: input.source, event: input.event } },
    create: { account_id: accountId, source: input.source, event: input.event, ...data },
    update: data,
    select,
  });
  return toPublic(row);
}

export async function deleteCommerceRule(tx: TenantTransaction, accountId: string, source: CommerceSource, event: CommerceEventName): Promise<boolean> {
  const { count } = await tx.commerce_event_rules.deleteMany({ where: { account_id: accountId, source, event } });
  return count > 0;
}

/**
 * After the admin switched a rule off or deleted it: its waiting reminders 2 and 3 are skipped for good, so none goes out
 * when the rule is switched on again. Runs as the worker, the only role that writes them.
 */
export async function stopRemindersOfRule(accountId: string, source: CommerceSource, event: CommerceEventName): Promise<void> {
  if (event !== 'checkout_abandoned') return;
  await withTenant({ accountId, role: 'owner' }, (tx) => stopSourceFollowupsTx(tx, accountId, source, 'rule_disabled'), getWorkerPrisma());
}
