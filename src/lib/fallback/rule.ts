// v2.3-d: the backup rule as it is saved with its parent (campaign, flow step, store rule, order message) and frozen in message_fallbacks.rule.
//
//   { steps: [{ channel: 'sms', template_id, values: { <template variable>: value } }], on_marketing_limit, marketing }
//
// `steps` holds exactly one step today; another channel becomes a second one. A value is a typed text, the person's stop link, or a field: for a
// campaign a contact field, for a store rule or an order message a field of the event, which the sender looks up (resolveFallbackValues).
import { z } from 'zod';
import type { TenantTransaction } from '@/lib/db/tenant';
import { hasPlaceholder, smsStepProblems, type SmsStepValue } from '@/lib/flows/sms-step';

const value = z.discriminatedUnion('type', [
  z.object({ type: z.literal('static'), value: z.string().max(1024) }).strict(),
  z.object({ type: z.literal('stop_link') }).strict(),
  z.object({ type: z.literal('field'), value: z.string().trim().min(1).max(64) }).strict(),
  z.object({ type: z.literal('custom_field'), value: z.string().uuid() }).strict(),
]);
const step = z.object({ channel: z.literal('sms'), template_id: z.string().uuid().toLowerCase(), values: z.record(z.string().min(1).max(40), value) }).strict();
/** What a browser may send. */
const input = z.object({ steps: z.array(step).length(1), on_marketing_limit: z.boolean().default(false) }).strict();

export type FallbackValue = z.infer<typeof value>;
/** `marketing`: the WhatsApp message is marketing, decided by the server. Its backup must then be a promotional SMS, or the person's SMS consent, stop
 * and hours would be passed by. */
export type FallbackRule = z.infer<typeof input> & { marketing: boolean };
export type FallbackKind = 'campaign' | 'flow' | 'store_rule' | 'order_message';

/** Whether a WhatsApp template counts as marketing here: anything but utility, one of no known category included. */
export const countsAsMarketing = (category: string | null | undefined): boolean => (category ?? '').toUpperCase() !== 'UTILITY';

/** The most backup SMS of a campaign that names no number of its own, and the largest number it may name. */
export const FALLBACK_MAX_DEFAULT = 1000;
export const FALLBACK_MAX = 100_000;

export class FallbackRuleError extends Error {
  /** `field`: the part of the rule, `template_id` or `values.<variable>`. */
  constructor(readonly code: string, readonly field: string | null = null) { super(code); this.name = 'FallbackRuleError'; }
}

/** The contact fields a campaign's backup can use, as in its own variables. A CSV column cannot: its values are not kept. */
export const CAMPAIGN_FIELDS = ['name', 'phone', 'email', 'company'] as const;

/** A rule from a browser body. Throws FallbackRuleError. Not enough to save it: checkFallbackRule must pass too. */
export function parseFallbackRule(raw: unknown, kind: FallbackKind, marketing: boolean): FallbackRule {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw new FallbackRuleError('invalid_rule');
  for (const [name, v] of Object.entries(parsed.data.steps[0].values))
    if (kind === 'campaign' ? v.type === 'field' && !(CAMPAIGN_FIELDS as readonly string[]).includes(v.value) : v.type === 'custom_field')
      throw new FallbackRuleError('invalid_rule', `values.${name}`);
  return { ...parsed.data, marketing };
}

/** A stored rule, or null when it is none. One that does not say what the message is counts as marketing. */
export function readFallbackRule(raw: unknown): FallbackRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { marketing, ...rest } = raw as Record<string, unknown>;
  const parsed = input.safeParse(rest);
  return parsed.success ? { ...parsed.data, marketing: marketing !== false } : null;
}

/**
 * When a rule is saved: the template is the workspace's own, live, tested and not for one-time codes, every variable has a value that fits, and
 * a marketing message has a promotional one. Everything about the template is checked again just before the SMS. Throws FallbackRuleError with
 * the codes of smsStepProblems, or 'smsNotPromotional'. Returns true when a promotional template has no stop link: the form warns, and a
 * caller that lets anyone but an admin save must refuse it.
 */
export async function checkFallbackRule(tx: TenantTransaction, accountId: string, rule: FallbackRule): Promise<{ noStopLink: boolean }> {
  const [{ template_id, values }] = rule.steps;
  // Loaded on use: the delivery reports read rules too, and must not load the flow engine.
  const { smsTemplatesFor } = await import('@/lib/flows/versions');
  const templates = await smsTemplatesFor(tx, accountId, [{ node_type: 'send_sms' }]);
  const asStep = Object.fromEntries(Object.entries(values).map(([name, v]): [string, SmsStepValue] =>
    // A looked-up value is only known at the send; the placeholder says so to the shared check.
    [name, v.type === 'static' || v.type === 'stop_link' ? v : { type: 'static', value: '{{field}}' }]));
  const problems = smsStepProblems({ sms_template_id: template_id, values: asStep }, templates);
  const error = problems.find((p) => p.severity === 'error');
  if (error) throw new FallbackRuleError(error.key, error.field === 'sms_template_id' ? 'template_id' : error.field);
  if (rule.marketing && templates?.get(template_id)?.category !== 'promotional') throw new FallbackRuleError('smsNotPromotional', 'template_id');
  return { noStopLink: problems.some((p) => p.key === 'smsNoStopLink') };
}

export interface FallbackValues { values: Record<string, string>; stop_links: string[]; customer_values: string[] }

/** The rule's values for one person. `lookup` answers every value that is not typed; '' refuses the SMS later (missing_value). A typed text may
 * hold {{...}} (a flow), which `lookup` gets too. Looked-up values count as chosen by the customer: the SMS check is stricter for those.
 * Not so what a store or an order says itself (an order number of ten digits is no phone number): there only a customer_ field, as in an SMS notice. */
export function resolveFallbackValues(rule: FallbackRule, lookup: (value: Exclude<FallbackValue, { type: 'stop_link' }>) => string): FallbackValues {
  const out: FallbackValues = { values: {}, stop_links: [], customer_values: [] };
  for (const [name, v] of Object.entries(rule.steps[0].values)) {
    if (v.type === 'stop_link') { out.stop_links.push(name); continue; }
    const typed = v.type === 'static' && !hasPlaceholder(v.value);
    out.values[name] = (typed ? v.value : lookup(v)).trim().slice(0, 1024);
    if (!typed && !(v.type === 'field' && !v.value.startsWith('customer_'))) out.customer_values.push(name);
  }
  return out;
}
