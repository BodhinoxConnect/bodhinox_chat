import { z } from 'zod';
import type { TenantTransaction } from '@/lib/db/tenant';
import { COMMERCE_EVENTS, isVariableMap, type CommerceEventName } from '@/lib/commerce/event-rules';
import { NOT_PRODUCT_TEMPLATE } from '@/lib/whatsapp/not-product-template';
import { STOP_LINK_FIELD } from '@/lib/commerce/variable-map';
import { parseParentFallback, publicFallback } from '@/lib/fallback/save';
import { checkRuleSms, ruleFallbackToStore } from '@/lib/integrations/commerce-rules';
import { SHOPIFY_TEMPLATE_FIELDS } from './webhooks';

/**
 * Shopify event rules for the settings card: one rule per event (enabled,
 * template, number, delay, variable map). App-role tenant transactions only;
 * RLS lets members read and admins write.
 */

export interface ShopifyRuleDto {
  event: CommerceEventName;
  enabled: boolean;
  template_name: string;
  template_language: string | null;
  whatsapp_config_id: string | null;
  delay_minutes: number;
  variable_map: Record<string, string>;
  /** Set: by SMS with this DLT template instead of WhatsApp (v2.3-b). */
  sms_template_id: string | null;
  /** The backup SMS of a WhatsApp notice (v2.3-d). */
  fallback: ReturnType<typeof publicFallback>;
}

export interface RuleTemplateDto {
  name: string;
  language: string | null;
  category: string;
  waba_id: string | null;
  variable_count: number;
}

const FIELDS = new Set<string>(SHOPIFY_TEMPLATE_FIELDS);

export const RuleBody = z.object({
  event: z.enum(COMMERCE_EVENTS),
  enabled: z.boolean(),
  template_name: z.string().trim().max(512),
  sms_template_id: z.string().uuid().nullable().optional(),
  template_language: z.string().trim().max(15).nullable().optional(),
  whatsapp_config_id: z.string().uuid().nullable().optional(),
  delay_minutes: z.number().int().min(0).max(10080),
  fallback: z.unknown().optional(),
  variable_map: z.record(z.string(), z.string()).refine((m) => isVariableMap(m) && Object.values(m).every((f) => FIELDS.has(f) || f === STOP_LINK_FIELD)),
}).refine((b) => b.sms_template_id || (b.template_name && !Object.values(b.variable_map).includes(STOP_LINK_FIELD)));
export type RuleInput = z.infer<typeof RuleBody>;

export class ShopifyRuleError extends Error {
  constructor(public readonly reason: 'template_not_found' | 'template_not_on_number' | 'number_not_found') {
    super(reason);
    this.name = 'ShopifyRuleError';
  }
}

export async function listShopifyRules(tx: TenantTransaction, accountId: string): Promise<ShopifyRuleDto[]> {
  const rows = await tx.$queryRaw<(Omit<ShopifyRuleDto, 'variable_map' | 'fallback'> & { variable_map: unknown; fallback_rule: unknown })[]>`
    SELECT event,enabled,template_name,template_language,whatsapp_config_id,delay_minutes,variable_map,sms_template_id,fallback_rule
    FROM commerce_event_rules WHERE account_id=${accountId}::uuid AND source='shopify'`;
  return rows.map(({ fallback_rule, ...r }) => ({ ...r, variable_map: isVariableMap(r.variable_map) ? r.variable_map : {}, fallback: publicFallback(fallback_rule) }));
}

/** The rule events a live flow with Shopify as its order source answers too (backlog 329 a): that customer gets both messages. */
export async function listShopifyFlowEvents(tx: TenantTransaction, accountId: string): Promise<CommerceEventName[]> {
  const rows = await tx.$queryRaw<{ event: CommerceEventName }[]>`
    SELECT DISTINCT CASE v.trigger_type WHEN 'order_shipped' THEN 'order_fulfilled' ELSE v.trigger_type END AS event
    FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
    WHERE f.account_id=${accountId}::uuid AND f.status='active' AND v.trigger_config->>'source'='shopify'
      AND v.trigger_type IN ('order_created','order_paid','order_shipped')`;
  return rows.map((r) => r.event);
}

/** Approved templates a rule can send, with how many body variables each has. */
export async function listRuleTemplates(tx: TenantTransaction, accountId: string): Promise<RuleTemplateDto[]> {
  const rows = await tx.$queryRaw<{ name: string; language: string | null; category: string; waba_id: string | null; body_text: string }[]>`
    SELECT name,language,category,waba_id,body_text FROM message_templates
    WHERE account_id=${accountId}::uuid AND upper(status)='APPROVED' AND template_kind='standard'
    ORDER BY name, language LIMIT 500`;
  return rows.map(({ body_text, ...r }) => {
    const indexes = [...(body_text ?? '').matchAll(/\{\{\s*(\d{1,2})\s*\}\}/g)].map((m) => Number(m[1]));
    return { ...r, variable_count: indexes.length ? Math.max(...indexes) : 0 };
  });
}

/** Creates or replaces the rule for one event. Admin only (RLS). */
export async function saveShopifyRule(tx: TenantTransaction, accountId: string, input: RuleInput): Promise<ShopifyRuleDto> {
  const smsId = input.sms_template_id || null;
  const smsName = smsId ? await checkRuleSms(tx, accountId, 'shopify', { event: input.event, enabled: input.enabled, smsTemplateId: smsId, variableMap: input.variable_map }) : null;
  const language = smsName === null ? input.template_language || null : null;
  const configId = input.whatsapp_config_id || null;
  const templates = smsName !== null ? [] : await tx.$queryRaw<{ waba_id: string | null }[]>`
    SELECT waba_id FROM message_templates
    WHERE account_id=${accountId}::uuid AND name=${input.template_name} AND upper(status)='APPROVED' AND ${NOT_PRODUCT_TEMPLATE}
      AND (${language}::text IS NULL OR lower(language)=lower(${language}::text))`;
  if (smsName === null && !templates.length) throw new ShopifyRuleError('template_not_found');
  if (configId) {
    const [number] = await tx.$queryRaw<{ waba_id: string | null }[]>`
      SELECT waba_id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND id=${configId}::uuid`;
    if (!number) throw new ShopifyRuleError('number_not_found');
    if (smsName === null && number.waba_id && !templates.some((t) => !t.waba_id || t.waba_id === number.waba_id))
      throw new ShopifyRuleError('template_not_on_number');
  }
  const fallback = await ruleFallbackToStore(tx, accountId, 'shopify', { event: input.event, enabled: input.enabled,
    template: smsName === null ? { name: input.template_name, language } : null, fallback: parseParentFallback(input.fallback, 'store_rule', (field) => FIELDS.has(field)) });
  const map = JSON.stringify(input.variable_map);
  await tx.$executeRaw`
    INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language,whatsapp_config_id,delay_minutes,variable_map,sms_template_id,fallback_rule)
    VALUES(${accountId}::uuid,'shopify',${input.event},${input.enabled},${smsName ?? input.template_name},${language},${configId}::uuid,${input.delay_minutes},${map}::jsonb,${smsId}::uuid,${fallback ? JSON.stringify(fallback) : null}::jsonb)
    ON CONFLICT(account_id,source,event) DO UPDATE SET enabled=EXCLUDED.enabled, template_name=EXCLUDED.template_name,
      template_language=EXCLUDED.template_language, whatsapp_config_id=EXCLUDED.whatsapp_config_id,
      delay_minutes=EXCLUDED.delay_minutes, variable_map=EXCLUDED.variable_map, sms_template_id=EXCLUDED.sms_template_id,
      fallback_rule=CASE WHEN ${fallback === undefined} THEN commerce_event_rules.fallback_rule ELSE EXCLUDED.fallback_rule END`;
  const rules = await listShopifyRules(tx, accountId);
  const saved = rules.find((r) => r.event === input.event);
  if (!saved) throw new Error('Rule was not saved');
  return saved;
}
