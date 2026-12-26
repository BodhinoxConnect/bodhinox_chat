// v2.3-d: the backup SMS of a WhatsApp campaign, as its create, its drafts and its page read it. The engine is lib/fallback.
//
//   request and draft: fallback: { rule: { steps: [{ channel: 'sms', template_id, values }], on_marketing_limit }, max?, optOutInText? }
//
// The browser never says whether the message is marketing: createCampaign knows its template. Starting a campaign asks for the same things as an
// SMS campaign (./sms): the plan, a connection, an own tested template, and a way to stop in a promotional text.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { checkFallbackRule, FALLBACK_MAX, FALLBACK_MAX_DEFAULT, FallbackRuleError, parseFallbackRule, readFallbackRule, type FallbackRule } from '@/lib/fallback/rule';
import { campaignFallbackSummary, type FallbackSummary } from '@/lib/fallback/summary';
import { hasPlaceholder } from '@/lib/flows/sms-step';

/** The most backup SMS a campaign may send. */
export const fallbackMaxSchema = z.number().int().min(1).max(FALLBACK_MAX);
const inputSchema = z.object({
  rule: z.unknown(), max: fallbackMaxSchema.default(FALLBACK_MAX_DEFAULT),
  /** An admin confirms that the approved text of a promotional template itself says how to stop, as for an SMS campaign. */
  optOutInText: z.boolean().optional(),
}).strict();
/** The column takes 20,000 bytes, and jsonb writes a space after every colon and comma. */
const RULE_BYTES = 16_000;

export interface CampaignFallback { rule: Omit<FallbackRule, 'marketing'>; max: number; optOutInText?: boolean }

const MESSAGES: Record<string, string> = {
  fallback_off: 'Backup SMS is not available',
  sms_not_connected: 'Connect your SMS provider in Settings first',
  sms_opt_out_missing: 'A promotional SMS must say how to stop: use the stop link, or let an admin confirm that the approved text says it',
};
/** `code` names the sentence the screen shows, `field` the part of the form: max, template_id or values.<variable>. */
export class CampaignFallbackError extends AuthError {
  constructor(code: string, readonly field: string | null = null, status = 400) {
    super(MESSAGES[code] ?? 'Check the backup SMS of this campaign', status, code);
    this.name = 'CampaignFallbackError';
  }
}
const asCampaignError = (error: unknown) => (error instanceof FallbackRuleError ? new CampaignFallbackError(error.code, error.field) : error);

/** The answer of a route when the backup is refused; null for every other error. */
export const fallbackErrorResponse = (error: unknown): NextResponse | null => (error instanceof CampaignFallbackError
  ? NextResponse.json({ error: error.message, code: error.code, field: error.field }, { status: error.status, headers: { 'Cache-Control': 'no-store' } }) : null);

/** From a browser body; null when it has none. Refused, never ignored, while the switch is off: the member would count on an SMS that never goes. */
export function parseCampaignFallback(raw: unknown): CampaignFallback | null {
  if (raw === undefined || raw === null) return null;
  if (!sendFallbackEnabled()) throw new CampaignFallbackError('fallback_off');
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw new CampaignFallbackError('invalid_rule', parsed.error.issues[0]?.path[0] === 'max' ? 'max' : null);
  const { rule: rawRule, max, optOutInText } = parsed.data;
  try {
    const { marketing: _marketing, ...rule } = parseFallbackRule(rawRule, 'campaign', true);
    void _marketing;
    if (Buffer.byteLength(JSON.stringify(rule)) > RULE_BYTES) throw new CampaignFallbackError('invalid_rule');
    return { rule, max, ...(optOutInText ? { optOutInText } : {}) };
  } catch (error) { throw asCampaignError(error); }
}

/** A draft keeps an unfinished rule, but never the SMS template of another workspace. */
export async function checkDraftFallback(tx: TenantTransaction, accountId: string, { rule }: CampaignFallback): Promise<void> {
  const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${rule.steps[0].template_id}::uuid`;
  if (!found.length) throw new CampaignFallbackError('smsTemplateMissing', 'template_id');
}

/** When the campaign is created: the rule as it is stored, or a refusal. `role` is the member's current one. The custom fields it names are
 * checked by the caller, with those of the campaign. */
export async function checkCampaignFallback(tx: TenantTransaction, accountId: string, role: AccountRole, input: CampaignFallback, marketing: boolean): Promise<FallbackRule> {
  await requireFeature(tx, accountId, 'sms');
  const [connection] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM sms_connections WHERE account_id=${accountId}::uuid`;
  if (connection?.status !== 'active') throw new CampaignFallbackError('sms_not_connected', null, 409);
  // A campaign has no {{...}} in a typed text: it would go out as it stands.
  const typed = Object.entries(input.rule.steps[0].values).find(([, v]) => v.type === 'static' && hasPlaceholder(v.value));
  if (typed) throw new CampaignFallbackError('smsValueDoesNotFit', `values.${typed[0]}`);
  const rule = { ...input.rule, marketing };
  const { noStopLink } = await checkFallbackRule(tx, accountId, rule).catch((error: unknown) => { throw asCampaignError(error); });
  if (noStopLink && !(input.optOutInText && hasMinRole(role, 'admin'))) throw new CampaignFallbackError('sms_opt_out_missing', 'values');
  return rule;
}

export interface CampaignFallbackView {
  /** As a create or a draft takes it, so a copy of the campaign can start with it. An admin's confirmation is given again. */
  fallback: { rule: Omit<FallbackRule, 'marketing'>; max: number };
  /** The WhatsApp message is marketing, so its backup is a promotional SMS. */
  marketing: boolean;
  counts: FallbackSummary;
}
/** The backup of one campaign with its counts; null when the campaign has none or is not in this workspace. Also while the switch is off: what went out stays visible. */
export async function campaignFallbackView(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<CampaignFallbackView | null> {
  const [row] = await tx.$queryRaw<{ rule: unknown; max: number | null }[]>`SELECT fallback_rule AS rule, fallback_max AS max FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND fallback_rule IS NOT NULL`;
  const stored = readFallbackRule(row?.rule);
  if (!stored) return null;
  const { marketing, ...rule } = stored;
  return { fallback: { rule, max: row.max ?? FALLBACK_MAX_DEFAULT }, marketing, counts: await campaignFallbackSummary(tx, accountId, broadcastId) };
}
