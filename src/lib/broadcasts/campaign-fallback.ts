// v2.3-d: the backup SMS of a WhatsApp campaign, as its create, its drafts and its page read it. The engine is lib/fallback.
//
//   request and draft: fallback: { rule: { steps: [{ channel: 'sms', template_id, values }, { channel: 'email', subject, text, values }], on_marketing_limit },
//     max?, optOutInText? }; the SMS, the email (v2.3-e), or both in this order. `max` counts people, whichever way they are reached.
//
// The browser never says whether the message is marketing: createCampaign knows its template and asks for the
// rest (lib/fallback/save).
import { z } from 'zod';
import { campaignUsableSql } from '@/lib/analytics/usable-channels';
import type { TenantTransaction } from '@/lib/db/tenant';
import { emailStepOf, sendFallbackEmailEnabled, sendFallbackEnabled, smsStepOf } from '@/lib/fallback/flag';
import { FALLBACK_MAX, FALLBACK_MAX_DEFAULT, readFallbackRule, type FallbackRule } from '@/lib/fallback/rule';
import { fallbackInputSchema, FallbackSaveError, parseSavedRule, type FallbackInput } from '@/lib/fallback/save';
import { campaignFallbackSummary, type FallbackEmailSummary, type FallbackSummary } from '@/lib/fallback/summary';

/** The most backup SMS a campaign may send. */
export const fallbackMaxSchema = z.number().int().min(1).max(FALLBACK_MAX);
const inputSchema = fallbackInputSchema.extend({ max: fallbackMaxSchema.default(FALLBACK_MAX_DEFAULT) });

export interface CampaignFallback extends FallbackInput { max: number }

/** From a browser body; null when it has none. Refused, never ignored, while the switch is off: the member would count on an SMS that never goes. */
export function parseCampaignFallback(raw: unknown): CampaignFallback | null {
  if (raw === undefined || raw === null) return null;
  if (!sendFallbackEnabled()) throw new FallbackSaveError('fallback_off');
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw new FallbackSaveError('invalid_rule', parsed.error.issues[0]?.path[0] === 'max' ? 'max' : null);
  const { rule, max, optOutInText } = parsed.data;
  const saved = parseSavedRule(rule, 'campaign');
  if (emailStepOf(saved) && !sendFallbackEmailEnabled()) throw new FallbackSaveError('fallback_email_off', 'email');
  return { rule: saved, max, ...(optOutInText ? { optOutInText } : {}) };
}

/** A stored draft without its email part while that is off, so that it can be saved again; undefined when nothing is left. */
export function draftFallback(stored: unknown): unknown {
  const { rule } = (stored ?? {}) as { rule?: { steps?: unknown } };
  if (sendFallbackEmailEnabled() || !Array.isArray(rule?.steps)) return stored;
  const steps = rule.steps.filter((s: { channel?: unknown } | null) => s?.channel !== 'email');
  return steps.length ? { ...(stored as object), rule: { ...rule, steps } } : undefined;
}

/** A draft keeps an unfinished rule, but never the SMS template of another workspace. */
export async function checkDraftFallback(tx: TenantTransaction, accountId: string, { rule }: CampaignFallback): Promise<void> {
  const sms = smsStepOf(rule);
  if (!sms) return;
  const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${sms.template_id}::uuid`;
  if (!found.length) throw new FallbackSaveError('smsTemplateMissing', 'template_id');
}

export interface CampaignFallbackView {
  /** As a create or a draft takes it, so a copy of the campaign can start with it. An admin's confirmation is given again. */
  fallback: { rule: Omit<FallbackRule, 'marketing'>; max: number };
  /** The WhatsApp message is marketing, so its backup is a promotional SMS. */
  marketing: boolean;
  /** The line "Backup SMS". */
  counts: FallbackSummary;
  /** The line "Backup email"; null when the rule has no email part. */
  email_counts: FallbackEmailSummary | null;
}
/** The backup of one campaign with its counts; null when the campaign has none or is not in this workspace. Also while the switch is off: what went out stays visible. */
export async function campaignFallbackView(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<CampaignFallbackView | null> {
  const [row] = await tx.$queryRaw<{ rule: unknown; max: number | null }[]>`SELECT fallback_rule AS rule, fallback_max AS max FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND fallback_rule IS NOT NULL AND ${campaignUsableSql(accountId)}`;
  const stored = readFallbackRule(row?.rule);
  if (!stored) return null;
  const { marketing, ...rule } = stored;
  return { fallback: { rule, max: row.max ?? FALLBACK_MAX_DEFAULT }, marketing, ...await campaignFallbackSummary(tx, accountId, broadcastId) };
}
