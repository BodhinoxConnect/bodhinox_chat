// v2.3-d: the backup rule as it is saved with its parent (campaign, flow step, store rule, order message) and frozen in message_fallbacks.rule.
//
//   { steps: [{ channel: 'sms', template_id, values: { <template variable>: value } },
//             { channel: 'email', subject, text, values: { <name>: value } }], on_marketing_limit, marketing }
//
// `steps` holds the SMS, the email (v2.3-e), or both in this order. The subject and the text of an email are plain text; {{name}} in them takes the value of
// that name, and the unsubscribe link is added by the server. A value is a typed text, the person's stop link, or a field: for a
// campaign a contact field, for a store rule or an order message a field of the event, which the sender looks up (resolveFallbackValues).
import { z } from 'zod';
import type { TenantTransaction } from '@/lib/db/tenant';
import { hasPlaceholder, smsStepProblems, type SmsStepValue } from '@/lib/flows/sms-step';
import { CAMPAIGN_FIELDS, emailStepOf, FALLBACK_EMAIL_LIMITS, sendFallbackEmailEnabled, smsStepOf } from './flag';

export { CAMPAIGN_FIELDS, countsAsMarketing, FALLBACK_MAX, FALLBACK_MAX_DEFAULT } from './flag';

const value = z.discriminatedUnion('type', [
  z.object({ type: z.literal('static'), value: z.string().max(1024) }).strict(),
  z.object({ type: z.literal('stop_link') }).strict(),
  z.object({ type: z.literal('field'), value: z.string().trim().min(1).max(64) }).strict(),
  z.object({ type: z.literal('custom_field'), value: z.string().uuid() }).strict(),
]);
const step = z.object({ channel: z.literal('sms'), template_id: z.string().uuid().toLowerCase(), values: z.record(z.string().min(1).max(40), value) }).strict();
const NAME = /^[A-Za-z0-9_]{1,40}$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]{1,40})\s*\}\}/g;
/** One line without control characters, also after the values are in it. */
export const oneLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
const email = z.object({ channel: z.literal('email'), subject: z.string().max(1000).transform(oneLine).pipe(z.string().min(1).max(FALLBACK_EMAIL_LIMITS.subject)),
  text: z.string().trim().min(1).max(FALLBACK_EMAIL_LIMITS.text).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/),
  values: z.record(z.string().regex(NAME), value).refine((v) => Object.keys(v).length <= 30) }).strict();
/** What a browser may send. */
const input = z.object({ steps: z.union([z.tuple([step]), z.tuple([step, email]), z.tuple([email])]), on_marketing_limit: z.boolean().default(false) }).strict();

export type FallbackValue = z.infer<typeof value>;
export type FallbackSmsStep = z.infer<typeof step>;
export type FallbackEmailStep = z.infer<typeof email>;
export type FallbackSteps = z.infer<typeof input>['steps'];
/** `marketing`: the WhatsApp message is marketing, decided by the server. Its backup must then be a promotional SMS, or the person's SMS consent, stop
 * and hours would be passed by. */
export type FallbackRule = z.infer<typeof input> & { marketing: boolean };
export type FallbackKind = 'campaign' | 'flow' | 'store_rule' | 'order_message';

export class FallbackRuleError extends Error {
  /** `field`: the part of the rule, `template_id` or `values.<variable>`; of its email part `email`, `email.subject`, `email.text` or `email.values.<name>`. */
  constructor(readonly code: string, readonly field: string | null = null) { super(code); this.name = 'FallbackRuleError'; }
}

/** Every value of the rule by the name of its field. */
export const fallbackValueEntries = (rule: { steps: FallbackSteps }): [string, FallbackValue][] => rule.steps.flatMap((s) =>
  Object.entries(s.values).map(([name, v]): [string, FallbackValue] => [`${s.channel === 'email' ? 'email.' : ''}values.${name}`, v]));

/** The email field of a refused body that is empty, too long or not plain text, so the member reads about the email and not about the SMS. */
function emailFault(raw: unknown): string | null {
  const steps = (raw as { steps?: unknown } | null)?.steps;
  const mail = Array.isArray(steps) ? steps.find((s) => s?.channel === 'email') : null;
  const part = mail ? email.safeParse(mail).error?.issues[0]?.path[0] : null;
  return part === 'subject' || part === 'text' ? `email.${part}` : null;
}

/** A rule from a browser body. Throws FallbackRuleError. Not enough to save it: checkFallbackRule must pass too. */
export function parseFallbackRule(raw: unknown, kind: FallbackKind, marketing: boolean): FallbackRule {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw new FallbackRuleError('invalid_rule', emailFault(raw));
  for (const [field, v] of fallbackValueEntries(parsed.data))
    if (kind === 'campaign' ? v.type === 'field' && !(CAMPAIGN_FIELDS as readonly string[]).includes(v.value) : v.type === 'custom_field')
      throw new FallbackRuleError('invalid_rule', field);
  const mail = emailStepOf(parsed.data);
  for (const [name, v] of Object.entries(mail?.values ?? {})) if (v.type === 'stop_link') throw new FallbackRuleError('invalid_rule', `email.values.${name}`);
  for (const part of ['subject', 'text'] as const) {
    const text = mail?.[part] ?? '';
    // A name without a value, or braces that name nothing: the person would read them.
    if (text.replace(PLACEHOLDER, '').includes('{{')) throw new FallbackRuleError('invalid_rule', `email.${part}`);
    const missing = [...text.matchAll(PLACEHOLDER)].find(([, name]) => !Object.hasOwn(mail!.values, name));
    if (missing) throw new FallbackRuleError('invalid_rule', `email.values.${missing[1]}`);
  }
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
 * caller that lets anyone but an admin save must refuse it. An email part (v2.3-e) needs the workspace's sender name and postal address: 'emailSenderMissing'.
 */
export async function checkFallbackRule(tx: TenantTransaction, accountId: string, rule: FallbackRule): Promise<{ noStopLink: boolean }> {
  if (emailStepOf(rule) && sendFallbackEmailEnabled()) {
    const { loadMarketingSettingsTx } = await import('@/lib/commerce/marketing-settings');
    const sender = await loadMarketingSettingsTx(tx, accountId);
    if (!sender.sender_name || !sender.sender_address) throw new FallbackRuleError('emailSenderMissing', 'email');
  }
  const sms = smsStepOf(rule);
  if (!sms) return { noStopLink: false };
  const { template_id, values } = sms;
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

/** `email`: the values of the email part, and which of them the customer may have chosen. */
export interface FallbackValues { values: Record<string, string>; stop_links: string[]; customer_values: string[]; email?: { values: Record<string, string>; customer_values: string[] } }

/** The rule's values for one person. `lookup` answers every value that is not typed; '' refuses the SMS later (missing_value). A typed text may
 * hold {{...}} (a flow), which `lookup` gets too. Looked-up values count as chosen by the customer: the SMS check is stricter for those.
 * Not so what a store or an order says itself (an order number of ten digits is no phone number): there only a customer_ field, as in an SMS notice. */
export function resolveFallbackValues(rule: FallbackRule, lookup: (value: Exclude<FallbackValue, { type: 'stop_link' }>) => string): FallbackValues {
  const resolve = (values: Record<string, FallbackValue> = {}) => {
    const out: Omit<FallbackValues, 'email'> = { values: {}, stop_links: [], customer_values: [] };
    for (const [name, v] of Object.entries(values)) {
      if (v.type === 'stop_link') { out.stop_links.push(name); continue; }
      const typed = v.type === 'static' && !hasPlaceholder(v.value);
      out.values[name] = (typed ? v.value : lookup(v)).trim().slice(0, 1024);
      if (!typed && !(v.type === 'field' && !v.value.startsWith('customer_'))) out.customer_values.push(name);
    }
    return out;
  };
  const mail = emailStepOf(rule);
  if (!mail) return resolve(smsStepOf(rule)?.values);
  const { values, customer_values } = resolve(mail.values);
  return { ...resolve(smsStepOf(rule)?.values), email: { values, customer_values } };
}

/** The email for one person; null when a value it uses is missing. Values go in once: braces in a value stay as they are. */
export function renderFallbackEmail(step: FallbackEmailStep, values: Record<string, string>): { subject: string; text: string } | null {
  let missing = false;
  const fill = (text: string) => text.replace(PLACEHOLDER, (_, name: string) => {
    const value = oneLine(Object.hasOwn(values, name) ? values[name] : '');
    missing ||= !value;
    return value;
  });
  const subject = oneLine(fill(step.subject)).slice(0, FALLBACK_EMAIL_LIMITS.subject), text = fill(step.text);
  return missing ? null : { subject, text };
}
