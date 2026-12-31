import { Prisma } from '@prisma/client';
import { NOT_PRODUCT_TEMPLATE } from '@/lib/whatsapp/not-product-template';
import type { TenantTransaction } from '@/lib/db/tenant';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { stopFallbacks } from '@/lib/fallback/settle';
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

const FOLLOWUP_KEY = /^commerce:([0-9a-f-]{36}):step:([23])$/i;

/**
 * An admin confirmed that an unclear reminder 2 or 3 did go out (Settings > Needs review): run its job once more, so the worker
 * records the step as sent and queues the next one. It sends nothing itself: the intent is accepted in the same transaction.
 * Returns false for any other key.
 */
export async function queueConfirmedFollowupTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string, jobType: string): Promise<boolean> {
  const match = FOLLOWUP_KEY.exec(intentKey);
  if (!match) return false;
  const eventId = match[1], step = Number(match[2]);
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    SELECT ${jobType},${accountId}::uuid,${JSON.stringify({ eventId, step })}::jsonb,${`needs-review:${intentId}`}
    WHERE EXISTS (SELECT 1 FROM commerce_event_followups WHERE account_id=${accountId}::uuid AND event_id=${eventId}::uuid
      AND step=${step}::smallint AND status='scheduled')
    ON CONFLICT(dedupe_key) DO NOTHING`;
  return true;
}

/**
 * Ends the series of the abandoned checkouts `which` selects (conditions on commerce_events e). `tx` must be a worker transaction.
 * - A waiting step is skipped.
 * - An unclear step may have gone out, so it stays 'scheduled' for review, and its reason becomes the stop instead of
 *   'outcome_unknown'. "It was sent" then settles it and queues nothing; "Send again" skips it.
 * - An unclear first message (`first`) has its reason on the event, where the review needs it: the stop is kept as a skipped step 2.
 *   So is the stop of an unclear order message when its store is disconnected.
 * - The backup SMS of a message that went out (v2.3-d) ends too. One that is held at this moment, by its own send or a merge, is not waited for.
 */
export async function stopSeriesTx(tx: TenantTransaction, accountId: string, which: Prisma.Sql, reason: CommerceEventReason, first: boolean): Promise<void> {
  // settleSentAndQueueNext holds the event while it adds the next step. Wait for it here, so the statements below see that row.
  await tx.$queryRaw`SELECT e.id FROM commerce_events e
    WHERE e.account_id=${accountId}::uuid AND e.event='checkout_abandoned' AND ${which} AND (e.status='scheduled' OR EXISTS (
      SELECT 1 FROM commerce_event_followups f WHERE f.account_id=e.account_id AND f.event_id=e.id AND f.status='scheduled'))
    ORDER BY e.id FOR UPDATE OF e`;
  if (sendFallbackEnabled()) {
    const backups = await tx.$queryRaw<{ id: string }[]>`SELECT b.id::text AS id FROM message_fallbacks b JOIN commerce_events e ON e.account_id=b.account_id AND e.id=b.source_id
      WHERE b.account_id=${accountId}::uuid AND b.source_kind='store_rule' AND b.state IN ('armed','waiting','running') AND e.event='checkout_abandoned' AND ${which}
      FOR UPDATE OF b SKIP LOCKED`;
    await stopFallbacks(tx, accountId, backups.map((row) => row.id), 'source_stopped');
  }
  await tx.$executeRaw`UPDATE commerce_event_followups f SET reason=${reason},
      status=CASE WHEN f.reason IS NULL THEN 'skipped' ELSE f.status END, settled_at=CASE WHEN f.reason IS NULL THEN now() END
    FROM commerce_events e
    WHERE f.account_id=${accountId}::uuid AND f.status='scheduled' AND (f.reason IS NULL OR f.reason='outcome_unknown')
      AND e.account_id=f.account_id AND e.id=f.event_id AND ${which}`;
  if (first) await tx.$executeRaw`INSERT INTO commerce_event_followups(account_id,event_id,step,status,reason,scheduled_for,settled_at)
    SELECT e.account_id,e.id,2,'skipped',${reason},now(),now() FROM commerce_events e
    WHERE e.account_id=${accountId}::uuid AND ${which}
      AND e.status='scheduled' AND e.reason='outcome_unknown' AND e.resolved_at IS NULL
    ON CONFLICT DO NOTHING`;
}

/** Why the series was stopped while this reminder was unclear, or null. `rows` are the event's reminders 2 and 3. */
export function stoppedWhileUnclear(rows: { step: number; status: string; reason: string | null }[], step: number): CommerceEventReason | null {
  const row = rows.find((r) => r.step === Math.max(step, 2));
  const stopped = step === 1 ? row?.status === 'skipped' : row?.status === 'scheduled' && row.reason !== 'outcome_unknown';
  return stopped ? (row!.reason as CommerceEventReason | null) : null;
}

/** Ends the series of these events. */
export async function stopFollowupsTx(tx: TenantTransaction, accountId: string, eventIds: string[], reason: CommerceEventReason): Promise<void> {
  if (eventIds.length) await stopSeriesTx(tx, accountId, Prisma.sql`e.id = ANY(${eventIds}::uuid[])`, reason, true);
}

/**
 * Ends every series of the source, so no reminder 2 or 3 goes out if the message is switched on again later. Call after the rule
 * is off: settleSentAndQueueNext holds the rule while it adds a row. Switching the message off does not end a waiting first
 * message, so it does not end an unclear one either; disconnecting the store does. `tx` must be a worker transaction.
 */
export async function stopSourceFollowupsTx(tx: TenantTransaction, accountId: string, source: CommerceSource,
  reason: 'rule_disabled' | 'store_disconnected'): Promise<void> {
  await stopSeriesTx(tx, accountId, Prisma.sql`e.source=${source}`, reason, reason === 'store_disconnected');
}

/**
 * One series per contact, for a source that does not stop older carts itself: a newer checkout ends the waiting reminders
 * 2 and 3 of the older ones. `tx` is the worker transaction that records the newer one.
 */
export async function keepNewestSeriesTx(tx: TenantTransaction, accountId: string, source: CommerceSource, contactId: string, eventId: string): Promise<void> {
  await lockSeriesTx(tx, accountId, contactId);
  await stopSeriesTx(tx, accountId, Prisma.sql`e.contact_id=${contactId}::uuid AND e.source=${source} AND e.id<>${eventId}::uuid`, 'newer_cart', false);
}

/** A newer checkout and the next step of an older one wait for each other here. Take it before any row lock. */
export async function lockSeriesTx(tx: TenantTransaction, accountId: string, contactId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`commerce-series:${accountId}:${contactId}`}, 0))`;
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
      WHERE account_id=${accountId}::uuid AND name=${step.template_name} AND status='APPROVED' AND ${NOT_PRODUCT_TEMPLATE}
        AND (${step.template_language}::text IS NULL OR lower(language)=lower(${step.template_language}::text)) LIMIT 1`;
    if (!found.length) throw new FollowupInputError('template_invalid');
  }
  const saved = await tx.$executeRaw`UPDATE commerce_event_rules SET followups=${steps.length ? JSON.stringify(steps) : null}::jsonb
    WHERE account_id=${accountId}::uuid AND source=${source} AND event='checkout_abandoned'`;
  if (!saved) throw new FollowupInputError('rule_missing');
}
