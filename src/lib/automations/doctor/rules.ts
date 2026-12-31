/**
 * Signal rows to findings (v1.5-k): the thresholds, the severities and the list's limits. Pure apart from hashing, so
 * every rule is tested without a database. The same rows always give the same findings with the same ids.
 */
import { createHash } from 'node:crypto';
import type { Channel } from '@/types';
import { resolveFallbackPolicy } from '@/lib/flows/fallback';
import { NODE_KEY, safeReason } from '@/lib/flows/node-metrics';
import { scopeChannels } from '@/lib/channels/capabilities';
import type { FlowChannelScope } from '@/lib/flows/types';
import { UNSENDABLE_TEMPLATE_STATUSES } from '@/lib/whatsapp/send-refusal-codes';
import {
  MAX_FINDINGS, MAX_FINDINGS_BYTES, MAX_NAME_CHARS, MAX_RELATED, SEVERITIES,
  type FixKey, type HealthFinding, type HealthItem, type HealthSeverity,
} from './types';

const HOUR_MS = 3_600_000;

const FAILING_MIN = 3;
const CRITICAL_MIN = 10;
const CRITICAL_SHARE = 0.25;
export const DROP_OFF_MIN = 10;
const DROP_OFF_INFO = 0.4;
const DROP_OFF_WARNING = 0.7;
/** How long past its time-out a run must be before it counts as stuck. */
export const STUCK_GRACE_HOURS = 6;
/** How late a timed wait must be. */
export const LATE_GRACE_HOURS = 1;

/** An item as a signal reads it. */
export interface ItemRef { id: string; name: string | null; channel: Channel | null }

/** A name a member typed, cut to 60 characters; null when empty. */
export const shortName = (value: string | null | undefined): string | null =>
  [...(value ?? '').trim()].slice(0, MAX_NAME_CHARS).join('').trim() || null;

/** A flow's channel, or null when it runs on both or on one without a section (website chat, Messenger). */
export const channelOfScope = (scope: string | null | undefined): Channel | null =>
  scope === 'any' || scope === 'webchat' || scope === 'messenger' ? null : scope === 'instagram' ? 'instagram' : 'whatsapp';

export function findingId(finding: Omit<HealthFinding, 'id'>): string {
  const parts = [finding.rule, finding.item.kind, finding.item.id, finding.step?.key ?? null, finding.step?.type ?? null,
    finding.reason ?? null, finding.label ?? null];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

const build = (finding: Omit<HealthFinding, 'id'>): HealthFinding => ({ id: findingId(finding), ...finding });
const item = (kind: HealthItem['kind'], ref: ItemRef): HealthItem => ({ kind, id: ref.id, name: shortName(ref.name), channel: ref.channel });
/** Step keys and types are identifiers; anything else is left out. */
const step = (key: string | null, type: string | null) => ({
  key: key && NODE_KEY.test(key) ? key : null, type: type === null ? null : safeReason(type),
});

const later = (a?: Date, b?: Date): Date | undefined => (a && b ? (a > b ? a : b) : a ?? b);
const lastAt = (row: { lastAt?: Date }) => (row.lastAt ? { last_at: row.lastAt.toISOString() } : {});

/** Adds up rows that fold to the same key (two free-text reasons both become 'other'). */
function folded<T extends { count: number; lastAt?: Date }>(rows: readonly T[], keyOf: (row: T) => string): T[] {
  const merged = new Map<string, T>();
  for (const row of rows) {
    const key = keyOf(row);
    const seen = merged.get(key);
    merged.set(key, seen ? { ...seen, count: seen.count + row.count, lastAt: later(seen.lastAt, row.lastAt) } : { ...row });
  }
  return [...merged.values()];
}

/** null below 3 failures; critical from 10, or from a quarter of the runs that started. */
function failureSeverity(failed: number, started: number): HealthSeverity | null {
  if (failed < FAILING_MIN) return null;
  return failed >= CRITICAL_MIN || (started > 0 && failed >= started * CRITICAL_SHARE) ? 'critical' : 'warning';
}

// ---- S1 and S2: failed runs and steps ----

export interface FlowFailureRow { flow: ItemRef; nodeKey: string | null; nodeType: string | null; reason: string | null; count: number; started: number; lastAt?: Date }

export function flowFailures(rows: readonly FlowFailureRow[]): HealthFinding[] {
  const safe = rows.map((row) => ({ ...row, reason: safeReason(row.reason) }));
  return folded(safe, (row) => JSON.stringify([row.flow.id, row.nodeKey, row.reason])).flatMap((row) => {
    const severity = failureSeverity(row.count, row.started);
    return severity ? [build({
      rule: 'flow_step_failing', severity, fix: 'open_runs', item: item('flow', row.flow), step: step(row.nodeKey, row.nodeType),
      reason: row.reason, facts: { failed: row.count, started: row.started }, ...lastAt(row),
    })] : [];
  });
}

export interface RuleFailureRow { rule: ItemRef; stepType: string | null; count: number; started: number; lastAt?: Date }

export function ruleFailures(rows: readonly RuleFailureRow[]): HealthFinding[] {
  return rows.flatMap((row) => {
    const severity = failureSeverity(row.count, row.started);
    return severity ? [build({
      rule: 'rule_step_failing', severity, fix: 'open_runs', item: item('automation', row.rule), step: step(null, row.stepType),
      facts: { failed: row.count, started: row.started }, ...lastAt(row),
    })] : [];
  });
}

export interface SequenceFailureRow { sequence: ItemRef; reason: string | null; count: number; lastAt?: Date }

export function sequenceFailures(rows: readonly SequenceFailureRow[]): HealthFinding[] {
  const safe = rows.map((row) => ({ ...row, reason: safeReason(row.reason) }));
  return folded(safe, (row) => JSON.stringify([row.sequence.id, row.reason])).flatMap((row) => {
    const severity = failureSeverity(row.count, 0);
    return severity ? [build({
      rule: 'sequence_failing', severity, fix: 'open_item', item: item('sequence', row.sequence), reason: row.reason, facts: { failed: row.count }, ...lastAt(row),
    })] : [];
  });
}

// ---- S3: stuck runs ----

export interface WaitingRunRow { flow: ItemRef; policy: unknown; lastAdvancedAt: Date; delayUntil: Date | null; waitUntil: Date | null }

/** Past its timed wait by an hour, or past its own time-out (counted from a payment wait's end) by six. */
export function isStuck(run: Omit<WaitingRunRow, 'flow'>, now: Date): boolean {
  if (run.delayUntil) return now.getTime() - run.delayUntil.getTime() > LATE_GRACE_HOURS * HOUR_MS;
  const since = Math.max(run.lastAdvancedAt.getTime(), run.waitUntil?.getTime() ?? 0);
  return now.getTime() - since > (resolveFallbackPolicy(run.policy).on_timeout_hours + STUCK_GRACE_HOURS) * HOUR_MS;
}

const stuckSeverity = (count: number): HealthSeverity => (count >= CRITICAL_MIN ? 'critical' : 'warning');

export function stuckFlowRuns(rows: readonly WaitingRunRow[], now: Date): HealthFinding[] {
  const stuck = rows.filter((row) => isStuck(row, now)).map((row) => ({ flow: row.flow, count: 1 }));
  return folded(stuck, (row) => row.flow.id).map((row) => build({
    rule: 'flow_runs_stuck', severity: stuckSeverity(row.count), fix: 'open_runs', item: item('flow', row.flow), facts: { stuck: row.count },
  }));
}

export function stuckRuleRuns(rows: readonly { rule: ItemRef; count: number }[]): HealthFinding[] {
  return rows.filter((row) => row.count > 0).map((row) => build({
    rule: 'rule_runs_stuck', severity: stuckSeverity(row.count), fix: 'open_runs', item: item('automation', row.rule), facts: { stuck: row.count },
  }));
}

// ---- S4: drop-off ----

export interface DropOffRow { flow: ItemRef; nodeKey: string; nodeType: string | null; timedOut: number; entered: number }

export function dropOff(rows: readonly DropOffRow[]): HealthFinding[] {
  return rows.flatMap((row) => {
    // A run that timed out at a step was at that step, even if its event is gone.
    const entered = Math.max(row.entered, row.timedOut);
    const share = entered > 0 ? row.timedOut / entered : 0;
    if (row.timedOut < DROP_OFF_MIN || share < DROP_OFF_INFO) return [];
    return [build({
      rule: 'step_drop_off', severity: share >= DROP_OFF_WARNING ? 'warning' : 'info', fix: 'open_step', item: item('flow', row.flow),
      step: step(row.nodeKey, row.nodeType), facts: { timed_out: row.timedOut, entered, percent: Math.round(share * 100) },
    })];
  });
}

// ---- S5: publish checks ----

export interface PublishCheckRow { kind: 'flow' | 'automation'; ref: ItemRef; problems: number; nodeKey: string | null; stepType: string | null }

export function publishChecks(rows: readonly PublishCheckRow[]): HealthFinding[] {
  return rows.filter((row) => row.problems > 0).map((row) => {
    const hasStep = row.nodeKey !== null || row.stepType !== null;
    return build({
      rule: 'publish_check_failed', severity: 'critical', fix: hasStep ? 'open_step' : 'open_item', item: item(row.kind, row.ref),
      ...(hasStep ? { step: step(row.nodeKey, row.stepType) } : {}), facts: { problems: row.problems },
    });
  });
}

// ---- S6: keyword clashes ----

export interface KeywordItem {
  kind: 'flow' | 'automation';
  id: string;
  name: string | null;
  scope: string | null;
  /** The one number a flow runs on; null: every number. A rule always runs on every number. */
  numberId: string | null;
  createdAt: Date;
  triggers: { match_type?: unknown; keywords?: unknown; case_sensitive?: unknown }[];
}

const NOT_COMPARED = new Set<unknown>(['intent', 'regex', 'not_contains']);

/** Each keyword in lower case, with the exact spellings it answers, or null when any spelling will do. */
function keywordsOf(entry: KeywordItem): Map<string, Set<string> | null> {
  const out = new Map<string, Set<string> | null>();
  for (const trigger of entry.triggers) {
    if (NOT_COMPARED.has(trigger.match_type) || !Array.isArray(trigger.keywords)) continue;
    for (const raw of trigger.keywords) {
      const spelling = typeof raw === 'string' ? raw.trim().normalize('NFC') : '';
      if (!spelling) continue;
      const keyword = spelling.toLowerCase();
      const spellings = out.get(keyword);
      if (!trigger.case_sensitive || spellings === null) out.set(keyword, null);
      else out.set(keyword, new Set([...(spellings ?? []), spelling]));
    }
  }
  return out;
}

/**
 * Items that answer the same keyword in the same chats. Only the oldest of two flows starts, a flow keeps its rule from
 * running, and two rules both run; so the finding is on the newer flow, the rule, and the newer rule.
 */
export function keywordClashes(items: readonly KeywordItem[]): HealthFinding[] {
  const sorted = [...items].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const channels = new Map(sorted.map((entry) => [entry, scopeChannels(entry.scope as FlowChannelScope | null)]));
  const holders = new Map<string, { other: KeywordItem; spellings: Set<string> | null }[]>();
  const found = new Map<string, { entry: KeywordItem; reason: string; keywords: Set<string>; others: Set<KeywordItem> }>();
  const note = (entry: KeywordItem, reason: string, keyword: string, other: KeywordItem) => {
    const key = `${entry.kind}:${entry.id}:${reason}`;
    const clash = found.get(key) ?? { entry, reason, keywords: new Set<string>(), others: new Set<KeywordItem>() };
    clash.keywords.add(keyword);
    clash.others.add(other);
    found.set(key, clash);
  };
  const meet = (a: KeywordItem, b: KeywordItem) => channels.get(a)!.some((channel) => channels.get(b)!.includes(channel)
    // A flow's number narrows WhatsApp chats only.
    && (channel !== 'whatsapp' || !a.numberId || !b.numberId || a.numberId === b.numberId));
  for (const entry of sorted) {
    for (const [keyword, spellings] of keywordsOf(entry)) {
      const earlier = holders.get(keyword) ?? [];
      for (const { other, spellings: theirs } of earlier) {
        if (!meet(entry, other) || (spellings && theirs && ![...spellings].some((spelling) => theirs.has(spelling)))) continue;
        if (entry.kind === 'flow' && other.kind === 'flow') note(entry, 'flow_first', keyword, other);
        else if (entry.kind === 'automation' && other.kind === 'automation') note(entry, 'both_run', keyword, other);
        else if (entry.kind === 'automation') note(entry, 'flow_blocks_rule', keyword, other);
        else note(other, 'flow_blocks_rule', keyword, entry);
      }
      holders.set(keyword, [...earlier, { other: entry, spellings }]);
    }
  }
  return [...found.values()].map(({ entry, reason, keywords, others }) => build({
    rule: 'keyword_clash', severity: reason === 'both_run' ? 'info' : 'warning', fix: 'change_keyword',
    item: item(entry.kind, { id: entry.id, name: entry.name, channel: channelOfScope(entry.scope) }), reason,
    facts: { keywords: keywords.size },
    related: [...others].slice(0, MAX_RELATED).map((other) => ({ kind: other.kind, id: other.id, name: shortName(other.name) })),
  }));
}

// ---- S7: templates ----

export interface TemplateUseRow {
  kind: 'flow' | 'automation' | 'sequence';
  ref: ItemRef;
  nodeKey: string | null;
  stepType: string | null;
  template: string;
  /** Whether any template of the workspace has this name. */
  known: boolean;
  /** The status of the copy a send would use; null when the language has no copy. */
  status: string | null;
}

/**
 * Flows and rules try any copy Meta has not blocked, and leave an unknown language to Meta. A sequence skips the message
 * unless the exact copy is there and approved (stepTemplateRefusal in lib/sequences/templates.ts).
 */
export function templateProblems(rows: readonly TemplateUseRow[]): HealthFinding[] {
  return rows.flatMap((row) => {
    const status = row.status?.toUpperCase() ?? null;
    const blocked = status !== null && UNSENDABLE_TEMPLATE_STATUSES.has(status);
    const strict = row.kind === 'sequence';
    const missing = !row.known || (strict && status === null);
    if (!missing && !blocked && !(strict && status !== 'APPROVED')) return [];
    return [build({
      rule: missing ? 'template_missing' : 'template_unsendable', severity: 'critical', fix: 'open_templates', item: item(row.kind, row.ref),
      ...(row.nodeKey !== null || row.stepType !== null ? { step: step(row.nodeKey, row.stepType) } : {}),
      reason: missing ? (row.known ? 'other_language' : null) : blocked ? safeReason(status!.toLowerCase()) : 'not_approved', label: shortName(row.template), facts: {},
    })];
  });
}

// ---- S8: numbers and Instagram accounts ----

export interface NumberRow { id: string; displayName: string | null; status: string; tokenRefused: boolean; issue: string | null }

/** A display name that is really a phone number is left out. */
const numberName = (value: string | null): string | null => (value && value.replace(/\D/g, '').length >= 7 ? null : value);

export function numberProblems(rows: readonly NumberRow[]): HealthFinding[] {
  return rows.flatMap((row) => {
    const ref = item('number', { id: row.id, name: numberName(row.displayName), channel: 'whatsapp' });
    const base = { severity: 'critical' as const, fix: 'reconnect_number' as const, item: ref, facts: {} };
    if (row.status !== 'connected' || row.tokenRefused)
      return [build({ ...base, rule: 'number_disconnected', reason: row.tokenRefused ? 'token' : safeReason(row.status) })];
    return row.issue ? [build({ ...base, rule: 'number_problem', reason: safeReason(row.issue.toLowerCase()) })] : [];
  });
}

export function instagramProblems(rows: readonly { id: string; username: string | null; status: string }[]): HealthFinding[] {
  return rows.map((row) => build({
    rule: 'instagram_disconnected', severity: 'critical', fix: 'reconnect_instagram',
    item: item('instagram', { id: row.id, name: row.username, channel: 'instagram' }), reason: safeReason(row.status), facts: {},
  }));
}

// ---- S9: messages the AI did not answer ----

/** The reasons someone can act on. Any other reason, new ones too, gives no finding. */
const AI_REASONS: Record<string, { fix: FixKey; severity: HealthSeverity; min: number }> = {
  number_disconnected: { fix: 'reconnect_number', severity: 'critical', min: 3 },
  not_configured: { fix: 'open_ai_settings', severity: 'critical', min: 3 },
  no_agent: { fix: 'open_ai_settings', severity: 'warning', min: 3 },
  workspace_ai_cap: { fix: 'open_ai_settings', severity: 'warning', min: 3 },
  reply_cap: { fix: 'open_ai_settings', severity: 'warning', min: 3 },
  plan_ai_limit: { fix: 'open_billing', severity: 'critical', min: 3 },
  plan_feature: { fix: 'open_billing', severity: 'warning', min: 3 },
  dispatch_failed: { fix: 'open_ai_settings', severity: 'warning', min: 3 },
  rate_limited: { fix: 'open_ai_settings', severity: 'warning', min: 3 },
  no_knowledge: { fix: 'add_knowledge', severity: 'warning', min: 10 },
  no_answer: { fix: 'add_knowledge', severity: 'warning', min: 10 },
};
export const AI_REASON_CODES: readonly string[] = Object.keys(AI_REASONS);

export function aiSkips(rows: readonly { reason: string; count: number }[]): HealthFinding[] {
  return folded(rows, (row) => row.reason).flatMap((row) => {
    const known = Object.hasOwn(AI_REASONS, row.reason) ? AI_REASONS[row.reason] : null;
    return known && row.count >= known.min ? [build({
      rule: 'ai_not_replying', severity: known.severity, fix: known.fix, item: { kind: 'ai', id: null, name: null, channel: null },
      reason: row.reason, facts: { events: row.count },
    })] : [];
  });
}

// ---- The list ----

const mainCount = ({ facts }: HealthFinding): number =>
  facts.failed ?? facts.stuck ?? facts.timed_out ?? facts.problems ?? facts.keywords ?? facts.events ?? 0;

/** One entry per id, worst first, at most 80 findings and 60,000 bytes; what does not fit is dropped from the end. */
export function finishList(all: readonly HealthFinding[]): { findings: HealthFinding[]; truncated: boolean } {
  const byId = new Map<string, HealthFinding>();
  for (const finding of all) {
    const seen = byId.get(finding.id);
    if (!seen || mainCount(finding) > mainCount(seen)) byId.set(finding.id, finding);
  }
  const sorted = [...byId.values()].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
    || mainCount(b) - mainCount(a) || a.id.localeCompare(b.id));
  const findings = sorted.slice(0, MAX_FINDINGS);
  while (findings.length && Buffer.byteLength(JSON.stringify(findings)) > MAX_FINDINGS_BYTES) findings.pop();
  return { findings, truncated: findings.length < sorted.length };
}

export const findingsHash = (findings: readonly HealthFinding[]): string =>
  createHash('sha256').update(JSON.stringify(findings)).digest('hex');
