/**
 * "Explain with AI" for the automation health page (v1.5-k): one model call for up to five findings. Server only.
 *
 * The model sees rule and reason codes, step types and counts: never a name, a template, a keyword, an id or customer
 * text. Its answer is kept only when every item refers to a finding it was given and every number comes from that
 * finding; the page's own text always stays. It counts under the workspace's Insights feature (switch, permission, usage).
 */
import { z } from 'zod';
import type { AccountRole } from '@/lib/auth/roles';
import { numbersIn } from '@/lib/ai/insights/narrative';
import { logAiEvent } from '@/lib/ai/log';
import { runAiTask } from '@/lib/ai/task';
import type { AiFallbackReason } from '@/lib/ai/types';
import { AUTOMATION_STEPS_BY_CHANNEL } from '@/lib/channels/capabilities';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { IMPLEMENTED_NODE_TYPES } from '@/lib/flows/node-registry';
import type { AppLocale } from '@/lib/i18n/locales';
import { chooseFindings, MAX_EXPLAINED, WINDOW_DAYS, type Explanation, type Explanations, type HealthFinding, type ItemFilter } from './types';

/** Room for five findings in a script that needs about one token per character. */
const DOCTOR_LIMITS = { maxInputChars: 6_000, maxOutputTokens: 1_800 };
const PROMPT_VERSION = 'automation-doctor.v1';
/** Of JSON text. As jsonb it can be larger; the column's CHECK leaves room for that (131072). */
const MAX_STORED_BYTES = 60_000;

const STEP_TYPES = new Set<string>([...IMPLEMENTED_NODE_TYPES, ...AUTOMATION_STEPS_BY_CHANNEL.whatsapp]);

const text = z.string().trim().min(1).max(300);
export const explanationSchema = z.object({
  items: z.array(z.object({ ref: z.string().regex(/^F[1-5]$/), why: text, next: text }).strict()).min(1).max(MAX_EXPLAINED),
}).strict();
export type ExplanationAnswer = z.infer<typeof explanationSchema>;

export function systemPrompt(locale: AppLocale): string {
  const language = new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? 'English';
  return [
    'You help a business owner understand problems that fixed checks found in their chat automations.',
    'The data block is a JSON list of findings. Each has a ref, a rule code, a severity, counts from the last 7 days and the place to fix it.',
    'For each finding return its ref, "why" (the most likely cause) and "next" (the first thing to check or change), each one short sentence of at most 140 characters.',
    'Use plain words, no codes and no refs in the sentences. Use only numbers given in that same finding, written as digits. If the reason is "other", say the cause is not clear.',
    'Never promise a result and never say that you changed something.',
    `Write "why" and "next" in ${language}.`,
    'Return {"items":[{"ref":"F1","why":"...","next":"..."}]}.',
  ].join('\n');
}

/** What the model reads. Built field by field, so a new field on a finding never reaches it by accident. */
export function modelInput(findings: readonly HealthFinding[]): string {
  return JSON.stringify({
    window_days: WINDOW_DAYS,
    findings: findings.map((finding, index) => ({
      ref: `F${index + 1}`, rule: finding.rule, severity: finding.severity, item_kind: finding.item.kind, channel: finding.item.channel,
      step_type: finding.step?.type ? (STEP_TYPES.has(finding.step.type) ? finding.step.type : 'other') : null,
      reason: finding.reason ?? null, facts: finding.facts, fix: finding.fix,
    })),
  });
}

/** Explanations by finding id, or null when any part of the answer is not grounded in the findings sent. */
export function validateExplanations(answer: ExplanationAnswer, findings: readonly HealthFinding[]): Explanations | null {
  const out: Explanations = {};
  for (const { ref, why, next } of answer.items) {
    const finding = findings[Number(ref.slice(1)) - 1];
    if (!finding || Object.hasOwn(out, finding.id)) return null;
    const allowed = new Set([...Object.values(finding.facts), WINDOW_DAYS]);
    for (const sentence of [why, next]) {
      // Digits of another script are not read by numbersIn, so they cannot be checked.
      if (/\bF[1-5]\b/.test(sentence) || /\p{Nd}/u.test(sentence.replace(/[0-9]/g, '')) || !numbersIn(sentence).every((n) => allowed.has(n))) return null;
    }
    out[finding.id] = { why, next };
  }
  return out;
}

const worker = (accountId: string) => ({ accountId, role: 'owner' as const });

interface Claim { token: Date; findings: HealthFinding[]; hash: string; explained: Explanations }

/** One request at a time per run; a claim left by a crash ends after two minutes. */
async function claimRun(accountId: string, runId: string, locale: string): Promise<Claim | null> {
  const [row] = await withTenant(worker(accountId), (tx) => tx.$queryRaw<{ token: Date; findings: HealthFinding[]; hash: string; explained: Explanations }[]>`
    UPDATE automation_health_runs SET explain_claimed_at=date_trunc('milliseconds', now())
    WHERE account_id=${accountId}::uuid AND id=${runId}::uuid AND (explain_claimed_at IS NULL OR explain_claimed_at < now() - interval '2 minutes')
    RETURNING explain_claimed_at AS token, findings, findings_hash AS hash, COALESCE(explanations->${locale}::text, '{}'::jsonb) AS explained`, getWorkerPrisma());
  return row ?? null;
}

async function releaseClaim(accountId: string, runId: string, token: Date): Promise<void> {
  await withTenant(worker(accountId), (tx) => tx.$executeRaw`UPDATE automation_health_runs SET explain_claimed_at=NULL
    WHERE account_id=${accountId}::uuid AND id=${runId}::uuid AND explain_claimed_at=${token}::timestamptz`, getWorkerPrisma());
}

type Stored = Record<string, Record<string, Explanation>>;

/** All languages, or when that is too large this one, or only the new ones. */
export function mergeExplanations(stored: Stored, locale: string, fresh: Explanations): Stored {
  const mine = { ...stored[locale], ...fresh };
  return [{ ...stored, [locale]: mine }, { [locale]: mine }].find((all) => Buffer.byteLength(JSON.stringify(all)) <= MAX_STORED_BYTES) ?? { [locale]: fresh };
}

/** Saves and ends the claim; null when a scan replaced the findings meanwhile. */
async function storeExplanations(accountId: string, runId: string, claim: Claim, locale: string, fresh: Explanations): Promise<Explanations | null> {
  return withTenant(worker(accountId), async (tx) => {
    const [row] = await tx.$queryRaw<{ explanations: Stored }[]>`SELECT explanations FROM automation_health_runs
      WHERE account_id=${accountId}::uuid AND id=${runId}::uuid AND findings_hash=${claim.hash} AND explain_claimed_at=${claim.token}::timestamptz FOR UPDATE`;
    if (!row) return null;
    const merged = mergeExplanations(row.explanations, locale, fresh);
    await tx.$executeRaw`UPDATE automation_health_runs SET explanations=${JSON.stringify(merged)}::jsonb, explain_claimed_at=NULL
      WHERE account_id=${accountId}::uuid AND id=${runId}::uuid`;
    return merged[locale];
  }, getWorkerPrisma());
}

export type ExplainResult =
  | { ok: true; explanations: Explanations }
  | { ok: false; reason: AiFallbackReason | 'not_found' | 'in_progress' | 'changed' };

export async function explainFindings(args: {
  accountId: string; userId: string; role: AccountRole; runId: string; item: ItemFilter | null; locale: AppLocale;
}): Promise<ExplainResult> {
  const { accountId, userId, role, runId, item, locale } = args;
  // Read as the member, so a run of another workspace is not found.
  const known = await withTenant({ accountId, userId, role }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM automation_health_runs WHERE account_id=${accountId}::uuid AND id=${runId}::uuid`);
  if (!known.length) return { ok: false, reason: 'not_found' };
  const claim = await claimRun(accountId, runId, locale);
  if (!claim) return { ok: false, reason: 'in_progress' };
  let settled = false;
  try {
    const chosen = chooseFindings(claim.findings, claim.explained, item);
    if (!chosen.length) return { ok: true, explanations: claim.explained };
    const result = await runAiTask({
      accountId, userId, role, feature: 'insights', promptVersion: PROMPT_VERSION, audience: 'staff', limits: DOCTOR_LIMITS,
      system: systemPrompt(locale), untrusted: [{ source: 'crm', label: 'findings', text: modelInput(chosen) }], schema: explanationSchema,
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    const fresh = validateExplanations(result.value as ExplanationAnswer, chosen);
    if (!fresh) {
      logAiEvent({ feature: 'insights', reason: 'invalid_output', accountId });
      return { ok: false, reason: 'invalid_output' };
    }
    const explanations = await storeExplanations(accountId, runId, claim, locale, fresh);
    if (!explanations) return { ok: false, reason: 'changed' };
    settled = true;
    return { ok: true, explanations };
  } finally {
    // Only this request's own claim: a scan in between already cleared it.
    if (!settled) await releaseClaim(accountId, runId, claim.token);
  }
}
