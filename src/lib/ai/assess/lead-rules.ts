// A workspace's own scoring rules (ai_lead_rules, v3.4-a). Admins write them (RLS), the assessment job reads the enabled ones. The model
// only says which sentences are true (signals r1 to r5); the points are added in code (classify.ts), so no text can set a score.

import type { TenantTransaction } from '@/lib/db/tenant';
import {
  MAX_LEAD_RULE_POINTS, MAX_LEAD_RULE_TEXT, MAX_LEAD_RULES, MAX_LEAD_RULES_EFFECT, MIN_LEAD_RULE_TEXT, type LeadRule,
} from './lead-rules-contract';

export * from './lead-rules-contract';

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** Validates a PUT body, exactly { rules: [{ text, points, enabled }] }; null when anything is off. Pure. */
export function parseLeadRules(body: unknown): LeadRule[] | null {
  if (!isObject(body) || !onlyKeys(body, ['rules']) || !Array.isArray(body.rules) || body.rules.length > MAX_LEAD_RULES) return null;
  const rules: LeadRule[] = [];
  for (const rule of body.rules) {
    if (!isObject(rule) || !onlyKeys(rule, ['text', 'points', 'enabled'])) return null;
    const { text, points, enabled } = rule;
    if (typeof text !== 'string' || typeof enabled !== 'boolean') return null;
    // One line: a line break or another control character is refused, not folded.
    if (/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text)) return null;
    const line = text.replace(/\s+/g, ' ').trim();
    const length = [...line].length;
    if (length < MIN_LEAD_RULE_TEXT || length > MAX_LEAD_RULE_TEXT) return null;
    if (!Number.isInteger(points) || points === 0 || Math.abs(points as number) > MAX_LEAD_RULE_POINTS) return null;
    rules.push({ text: line, points: points as number, enabled });
  }
  return rules;
}

/** The workspace's rules in their order. */
export async function readLeadRules(tx: TenantTransaction, accountId: string): Promise<LeadRule[]> {
  return tx.$queryRaw<LeadRule[]>`SELECT text, points::int AS points, enabled FROM ai_lead_rules
    WHERE account_id=${accountId}::uuid ORDER BY position LIMIT ${MAX_LEAD_RULES}`;
}

/** Replaces the workspace's rules, as the admin (RLS), with one audit row of numbers only. */
export async function saveLeadRules(tx: TenantTransaction, by: { accountId: string; userId: string }, rules: readonly LeadRule[]): Promise<void> {
  for (const [position, rule] of rules.entries())
    await tx.$executeRaw`INSERT INTO ai_lead_rules(account_id, position, text, points, enabled, updated_by)
      VALUES(${by.accountId}::uuid, ${position}::smallint, ${rule.text}, ${rule.points}::smallint, ${rule.enabled}, ${by.userId}::uuid)
      ON CONFLICT ON CONSTRAINT ai_lead_rules_position_key DO UPDATE
        SET text=EXCLUDED.text, points=EXCLUDED.points, enabled=EXCLUDED.enabled, updated_by=EXCLUDED.updated_by`;
  await tx.$executeRaw`DELETE FROM ai_lead_rules WHERE account_id=${by.accountId}::uuid AND position >= ${rules.length}`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${by.accountId}::uuid, ${by.userId}::uuid, 'ai.lead_rules_updated', ${by.accountId},
      ${JSON.stringify({ rules: rules.length, enabled: rules.filter((r) => r.enabled).length, points: rules.map((r) => r.points) })}::jsonb)`;
}

/** The rules the model named, by its labels r1 to rN, each once and in their order; any other label is dropped. */
export function matchedLeadRules(signals: unknown, rules: readonly LeadRule[]): LeadRule[] {
  const labels = new Set((Array.isArray(signals) ? signals : [signals]).filter((s) => typeof s === 'string')
    .flatMap((s) => s.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []));
  return rules.filter((_, i) => labels.has(`r${i + 1}`));
}

/** The points of these rules together, at most MAX_LEAD_RULES_EFFECT up or down. */
export const leadRulePoints = (matched: readonly LeadRule[]): number =>
  Math.max(-MAX_LEAD_RULES_EFFECT, Math.min(MAX_LEAD_RULES_EFFECT, matched.reduce((sum, rule) => sum + rule.points, 0)));
