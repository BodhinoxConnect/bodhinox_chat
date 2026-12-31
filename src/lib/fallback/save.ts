// v2.3-d: a backup rule as a browser sends it with its parent, and what saving it asks for. The same for a campaign, a store rule and an order
// message; a flow step is judged when the flow goes live (lib/flows/fallback-step).
//
//   fallback: { rule: { steps: [{ channel: 'sms', template_id, values }, { channel: 'email', subject, text, values }], on_marketing_limit }, optOutInText? }
//   with the SMS, the email (v2.3-e), or both in this order.
//
// The browser never says whether the message is marketing. A refusal answers { error, code, field }.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { canonicalJson } from '@/lib/flows/api-request';
import { hasPlaceholder } from '@/lib/flows/sms-step';
import { emailStepOf, fallbackSteps, sendFallbackEmailEnabled, sendFallbackEnabled, smsStepOf } from './flag';
import { checkFallbackRule, FallbackRuleError, fallbackValueEntries, parseFallbackRule, readFallbackRule, type FallbackKind, type FallbackRule } from './rule';

export const fallbackInputSchema = z.object({
  rule: z.unknown(),
  /** An admin confirms that the approved text of a promotional template itself says how to stop, as for an SMS campaign. */
  optOutInText: z.boolean().optional(),
}).strict();
/** The columns take 20,000 bytes, and jsonb writes a space after every colon and comma. */
const RULE_BYTES = 16_000;

export interface FallbackInput { rule: Omit<FallbackRule, 'marketing'>; optOutInText?: boolean }

const MESSAGES: Record<string, string> = {
  fallback_off: 'Backup SMS is not available',
  fallback_email_off: 'Backup email is not available',
  emailSenderMissing: 'Fill in the sender name and postal address for emails first',
  sms_not_connected: 'Connect your SMS provider in Settings first',
  sms_opt_out_missing: 'A promotional SMS must say how to stop: use the stop link, or let an admin confirm that the approved text says it',
};
/** `code` names the sentence the screen shows, `field` the part of the form: max, template_id, values.<variable>, email, email.subject, email.text or email.values.<name>. */
export class FallbackSaveError extends AuthError {
  constructor(code: string, readonly field: string | null = null, status = 400) {
    super(MESSAGES[code] ?? 'Check the backup SMS', status, code);
    this.name = 'FallbackSaveError';
  }
}
const asSaveError = (error: unknown) => (error instanceof FallbackRuleError ? new FallbackSaveError(error.code, error.field) : error);

/** The answer of a route when the backup is refused; null for every other error. */
export const fallbackErrorResponse = (error: unknown): NextResponse | null => (error instanceof FallbackSaveError
  ? NextResponse.json({ error: error.message, code: error.code, field: error.field }, { status: error.status, headers: { 'Cache-Control': 'no-store' } }) : null);

/** The rule's shape, without `marketing`: checkFallbackInput adds it. */
export function parseSavedRule(raw: unknown, kind: FallbackKind): Omit<FallbackRule, 'marketing'> {
  try {
    const { marketing: _marketing, ...rule } = parseFallbackRule(raw, kind, true);
    void _marketing;
    if (Buffer.byteLength(JSON.stringify(rule)) > RULE_BYTES) throw new FallbackSaveError('invalid_rule');
    return rule;
  } catch (error) { throw asSaveError(error); }
}

/** When the parent is saved: the rule as it is stored, or a refusal. Asks for the same things as an SMS campaign: the plan, a connection, an own
 * tested template, and a way to stop in a promotional text. `role` is the member's current one. */
export async function checkFallbackInput(tx: TenantTransaction, accountId: string, role: AccountRole, input: FallbackInput, marketing: boolean): Promise<FallbackRule> {
  // An email alone needs neither the SMS plan nor a provider.
  if (smsStepOf(input.rule)) {
    await requireFeature(tx, accountId, 'sms');
    const [connection] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM sms_connections WHERE account_id=${accountId}::uuid`;
    if (connection?.status !== 'active') throw new FallbackSaveError('sms_not_connected', null, 409);
  }
  // Only a flow has {{...}} in a typed text: here it would go out as it stands.
  const typed = fallbackValueEntries(input.rule).find(([, v]) => v.type === 'static' && hasPlaceholder(v.value));
  if (typed) throw new FallbackSaveError(typed[0].startsWith('email.') ? 'invalid_rule' : 'smsValueDoesNotFit', typed[0]);
  const rule = { ...input.rule, marketing };
  const { noStopLink } = await checkFallbackRule(tx, accountId, rule).catch((error: unknown) => { throw asSaveError(error); });
  if (noStopLink && !(input.optOutInText && hasMinRole(role, 'admin'))) throw new FallbackSaveError('sms_opt_out_missing', 'values');
  return rule;
}

/** The body field `fallback` of a store rule or an order message: undefined (not sent) keeps what is stored, null removes it. `fields`: the event or
 * order fields a value may name. */
export function parseParentFallback(raw: unknown, kind: 'store_rule' | 'order_message', fields: (name: string) => boolean): FallbackInput | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const parsed = fallbackInputSchema.safeParse(raw);
  if (!parsed.success) throw new FallbackSaveError('invalid_rule');
  const rule = parseSavedRule(parsed.data.rule, kind);
  const unknown = fallbackValueEntries(rule).find(([, v]) => v.type === 'field' && !fields(v.value));
  if (unknown) throw new FallbackSaveError('invalid_rule', unknown[0]);
  return { rule, ...(parsed.data.optOutInText ? { optOutInText: true } : {}) };
}

/** While the email switch is off its part cannot be added or changed, and a save that leaves it out (no screen shows it then) does not remove it. */
function keepStoredEmail(input: FallbackInput, stored: unknown): FallbackInput {
  const given = emailStepOf(input.rule), kept = emailStepOf(readFallbackRule(stored));
  if (given && canonicalJson(given) !== canonicalJson(kept)) throw new FallbackSaveError('fallback_email_off', 'email');
  return { ...input, rule: { ...input.rule, steps: fallbackSteps(smsStepOf(input.rule), kept)! } };
}

/** What an admin's save writes: the checked rule, null for none, or undefined to leave the stored one alone. A rule sent back as it is stored passes
 * without a new check while its parent is off or the switch is: nothing goes out then, and a parent can always be turned off. */
export async function parentFallbackToStore(tx: TenantTransaction, accountId: string, input: FallbackInput | null | undefined,
  parent: { stored: unknown; enabled: boolean; marketing: boolean }): Promise<FallbackRule | null | undefined> {
  if (!input) return input;
  if (!sendFallbackEmailEnabled()) input = keepStoredEmail(input, parent.stored);
  const on = sendFallbackEnabled();
  if ((!on || !parent.enabled) && canonicalJson(publicFallback(parent.stored)?.rule) === canonicalJson(input.rule)) return undefined;
  if (!on) throw new FallbackSaveError('fallback_off');
  const rule = await checkFallbackInput(tx, accountId, 'admin', input, parent.marketing);
  // The admin answers for this claim, as for a campaign.
  const sms = smsStepOf(rule);
  if (sms && input.optOutInText) await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,app_user_id(),'commerce.sms_opt_out_in_text',${accountId},${JSON.stringify({ template_id: sms.template_id })}::jsonb)`;
  return rule;
}

/** A stored rule as the screens read it, and may send it back. An admin's confirmation is given again. */
export function publicFallback(stored: unknown): { rule: Omit<FallbackRule, 'marketing'> } | null {
  const saved = readFallbackRule(stored);
  if (!saved) return null;
  const { marketing: _marketing, ...rule } = saved;
  void _marketing;
  return { rule };
}
