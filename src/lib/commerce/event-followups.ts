import type { TenantTransaction } from '@/lib/db/tenant';
import type { CommerceEventReason, CommerceSource } from './event-rules';
import { isVariableMap } from './variable-map';

/**
 * v1.4-c: reminders 2 and 3 for an abandoned checkout of a connected store (Shopify, WooCommerce).
 *
 * The steps are saved on the store's checkout_abandoned rule (commerce_event_rules.followups); the number and the on/off
 * come from that rule. What happened to a step is a row in commerce_event_followups. The sending itself is in
 * event-rules.ts (handleCommerceEventJob). On only when COMMERCE_FOLLOWUPS_ENABLED is exactly "true" (web and worker).
 */

export function commerceFollowupsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.COMMERCE_FOLLOWUPS_ENABLED === 'true';
}

export const FOLLOWUP_MAX_STEPS = 2;
/** Minutes after the step before it was sent. */
export const FOLLOWUP_DELAY = { min: 60, max: 10_080 } as const;

/** One saved step. Entry 0 of the list is step 2. */
export interface CommerceFollowupStep {
  template_name: string;
  template_language: string | null;
  delay_minutes: number;
  variable_map: Record<string, string>;
}

export type FollowupErrorCode =
  | 'source_invalid' | 'steps_invalid' | 'template_invalid' | 'language_invalid' | 'delay_invalid' | 'variables_invalid' | 'rule_missing';

export class FollowupInputError extends Error {
  constructor(public readonly code: FollowupErrorCode) {
    super(code);
    this.name = 'FollowupInputError';
  }
}

const TEMPLATE = /^[a-z0-9_]{1,512}$/;
const LANGUAGE = /^[A-Za-z]{2,3}(_[A-Za-z0-9]{2,8})?$/;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Validates one step (saved, snake_case fields). */
function readStep(raw: unknown): CommerceFollowupStep {
  const s = obj(raw);
  const name = typeof s.template_name === 'string' ? s.template_name.trim() : '';
  if (!TEMPLATE.test(name)) throw new FollowupInputError('template_invalid');
  const language = s.template_language === undefined || s.template_language === '' ? null : s.template_language;
  if (language !== null && (typeof language !== 'string' || !LANGUAGE.test(language))) throw new FollowupInputError('language_invalid');
  const delay = s.delay_minutes;
  if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < FOLLOWUP_DELAY.min || delay > FOLLOWUP_DELAY.max)
    throw new FollowupInputError('delay_invalid');
  const map = s.variable_map === undefined ? {} : s.variable_map;
  if (!isVariableMap(map)) throw new FollowupInputError('variables_invalid');
  return { template_name: name, template_language: language, delay_minutes: delay, variable_map: map };
}

/** The saved steps; anything unreadable counts as no steps. */
export function parseFollowups(value: unknown): CommerceFollowupStep[] {
  if (!Array.isArray(value) || value.length > FOLLOWUP_MAX_STEPS) return [];
  try {
    return value.map(readStep);
  } catch {
    return [];
  }
}

/** Validates a browser body { source, steps: [{ templateName, templateLanguage, delayMinutes, variableMap }] }. No steps = remove them. */
export function parseFollowupsInput(body: unknown): { source: CommerceSource; steps: CommerceFollowupStep[] } {
  const b = obj(body);
  if (b.source !== 'shopify' && b.source !== 'woocommerce') throw new FollowupInputError('source_invalid');
  if (!Array.isArray(b.steps) || b.steps.length > FOLLOWUP_MAX_STEPS) throw new FollowupInputError('steps_invalid');
  const steps = b.steps.map((raw) => {
    const s = obj(raw);
    return readStep({ template_name: s.templateName, template_language: s.templateLanguage, delay_minutes: s.delayMinutes, variable_map: s.variableMap });
  });
  // The column holds at most 8 KB; maps near that size are not real ones.
  if (Buffer.byteLength(JSON.stringify(steps)) > 6000) throw new FollowupInputError('variables_invalid');
  return { source: b.source, steps };
}

/** Outbound intent key (without the account) and job dedupe key of step 2 or 3. "Needs review" lists it as a store event. */
export function followupKey(eventId: string, step: number): string {
  return `commerce:${eventId}:step:${step}`;
}

/**
 * Records the next step and its job. Call in the worker transaction that settles the step before it as sent, so a step
 * exists only after the one before it really went out.
 */
export async function queueFollowupTx(tx: TenantTransaction, input: {
  accountId: string; eventId: string; step: number; delayMinutes: number; jobType: string;
}): Promise<void> {
  const { accountId, eventId, step } = input;
  const at = new Date(Date.now() + input.delayMinutes * 60_000);
  const added = await tx.$executeRaw`
    INSERT INTO commerce_event_followups(account_id,event_id,step,scheduled_for) VALUES(${accountId}::uuid,${eventId}::uuid,${step}::smallint,${at})
    ON CONFLICT DO NOTHING`;
  if (!added) return;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${input.jobType},${accountId}::uuid,${JSON.stringify({ eventId, step })}::jsonb,${followupKey(eventId, step)},${at})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** Skips the event's waiting step. An unclear send keeps its reason for review. `tx` must be a worker transaction. */
export async function stopFollowupsTx(tx: TenantTransaction, accountId: string, eventId: string, reason: CommerceEventReason): Promise<void> {
  await tx.$executeRaw`UPDATE commerce_event_followups SET status='skipped',reason=${reason},settled_at=now()
    WHERE account_id=${accountId}::uuid AND event_id=${eventId}::uuid AND status='scheduled' AND reason IS NULL`;
}

/** The steps saved on the source's checkout_abandoned rule. */
export async function getFollowups(tx: TenantTransaction, accountId: string, source: CommerceSource): Promise<{ rule_exists: boolean; steps: CommerceFollowupStep[] }> {
  const [rule] = await tx.$queryRaw<{ followups: unknown }[]>`SELECT followups FROM commerce_event_rules
    WHERE account_id=${accountId}::uuid AND source=${source} AND event='checkout_abandoned'`;
  return { rule_exists: Boolean(rule), steps: parseFollowups(rule?.followups) };
}

/** Saves the steps (none = back to the one message). Admin only (RLS). Each template must be approved in this workspace. */
export async function saveFollowups(tx: TenantTransaction, accountId: string, source: CommerceSource, steps: CommerceFollowupStep[]): Promise<void> {
  for (const step of steps) {
    const found = await tx.$queryRaw<{ found: number }[]>`SELECT 1 AS found FROM message_templates
      WHERE account_id=${accountId}::uuid AND name=${step.template_name} AND status='APPROVED'
        AND (${step.template_language}::text IS NULL OR lower(language)=lower(${step.template_language}::text)) LIMIT 1`;
    if (!found.length) throw new FollowupInputError('template_invalid');
  }
  const saved = await tx.$executeRaw`UPDATE commerce_event_rules SET followups=${steps.length ? JSON.stringify(steps) : null}::jsonb
    WHERE account_id=${accountId}::uuid AND source=${source} AND event='checkout_abandoned'`;
  if (!saved) throw new FollowupInputError('rule_missing');
}
