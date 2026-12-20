/**
 * What the automation health check reports (v1.5-k). Client-safe: no server imports. A finding holds codes, counts, ids
 * and the short names members gave their own automations; never customer text, an error message, a keyword or a phone number.
 */
import type { Channel } from '@/types';

export const SEVERITIES = ['critical', 'warning', 'info'] as const;
export type HealthSeverity = (typeof SEVERITIES)[number];

export const HEALTH_RULES = [
  'flow_step_failing', 'rule_step_failing', 'sequence_failing', 'flow_runs_stuck', 'rule_runs_stuck', 'step_drop_off',
  'publish_check_failed', 'keyword_clash', 'template_unsendable', 'template_missing',
  'number_disconnected', 'number_problem', 'instagram_disconnected', 'ai_not_replying',
] as const;
export type HealthRule = (typeof HEALTH_RULES)[number];

export const FIX_KEYS = [
  'open_step', 'open_runs', 'open_item', 'change_keyword', 'open_templates', 'reconnect_number', 'reconnect_instagram',
  'open_ai_settings', 'open_billing', 'add_knowledge',
] as const;
export type FixKey = (typeof FIX_KEYS)[number];

export const ITEM_KINDS = ['flow', 'automation', 'sequence', 'number', 'instagram', 'ai'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export interface HealthItem { kind: ItemKind; id: string | null; name: string | null; channel: Channel | null }
export interface RelatedItem { kind: ItemKind; id: string; name: string | null }

export interface HealthFinding {
  /** 16 hex characters, the same between scans (findingId in rules.ts). */
  id: string;
  rule: HealthRule;
  severity: HealthSeverity;
  fix: FixKey;
  item: HealthItem;
  step?: { key: string | null; type: string | null };
  /** A short code, or 'other'. */
  reason?: string | null;
  /** A template name. */
  label?: string | null;
  facts: Record<string, number>;
  /** When it last failed (ISO), so a problem fixed since can be told from one that goes on. */
  last_at?: string;
  /** The other items involved, at most MAX_RELATED. */
  related?: RelatedItem[];
}

export interface Explanation { why: string; next: string }
/** The AI's plain words by finding id, in one language. */
export type Explanations = Record<string, Explanation>;

/** One item's findings only ("Why is this failing?"). */
export interface ItemFilter { kind: ItemKind; id: string }

/** The run GET /api/automations/health returns. */
export interface HealthRun {
  id: string;
  scanned_at: string;
  findings: HealthFinding[];
  truncated: boolean;
  failed_signals: string[];
  explanations: Explanations;
}

export const WINDOW_DAYS = 7;
export const MAX_FINDINGS = 80;
/** Of JSON text. As jsonb it can be larger; the column's CHECK leaves room for that (131072). */
export const MAX_FINDINGS_BYTES = 60_000;
export const MAX_NAME_CHARS = 60;
export const MAX_RELATED = 3;
/** Findings one Explain press covers. */
export const MAX_EXPLAINED = 5;

export const matchesItem = (finding: HealthFinding, item: ItemFilter): boolean =>
  (finding.item.kind === item.kind && finding.item.id === item.id)
  || (finding.related ?? []).some((other) => other.kind === item.kind && other.id === item.id);

/** What Explain would cover next: up to MAX_EXPLAINED findings without an explanation, in stored order. Pure. */
export function chooseFindings(findings: readonly HealthFinding[], explained: Explanations, item?: ItemFilter | null): HealthFinding[] {
  return findings.filter((finding) => !Object.hasOwn(explained, finding.id) && (!item || matchesItem(finding, item))).slice(0, MAX_EXPLAINED);
}
