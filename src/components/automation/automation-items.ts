/**
 * The Automation list's rows: flows, rules (the automations table) and
 * Instagram sequences as one shape, so one list shows them under
 * All / Flows / Rules / Sequences. Pure: no React and no I/O.
 *
 * Status: a flow keeps its own (draft, testing, live, stopped, archived); a
 * rule is live while on, otherwise stopped once it ever ran and a draft until
 * then; a sequence is live or stopped.
 */

import type { Channel } from '@/types';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import type { FlowChannelScope, FlowTriggerType, IgCommentTriggerConfig } from '@/lib/flows/types';

export type AutomationKind = 'flow' | 'rule' | 'sequence';
export const AUTOMATION_KINDS: readonly AutomationKind[] = ['flow', 'rule', 'sequence'];
/** The list's tabs: every kind, or one. */
export type KindTab = 'all' | AutomationKind;
export const KIND_TABS: readonly KindTab[] = ['all', ...AUTOMATION_KINDS];

export type ItemStatus = 'active' | 'paused' | 'draft' | 'testing' | 'archived';
export type StatusFilter = 'all' | ItemStatus;
export const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'active', 'paused', 'draft', 'testing', 'archived'];

/** A flow as GET /api/flows returns it (the fields the list reads). */
export interface FlowRow {
  id: string;
  /** Who created the flow (audit identity; may have left the account). */
  user_id: string;
  name: string;
  description: string | null;
  status: 'draft' | 'active' | 'paused' | 'archived';
  trigger_type: FlowTriggerType;
  trigger_config: { keywords?: string[] } | Record<string, unknown>;
  extra_triggers?: unknown;
  execution_count: number;
  last_executed_at: string | null;
  test_numbers?: string[];
  test_usernames?: string[];
  /** Absent on rows read before Phase 11: WhatsApp. */
  /** GET /api/flows leaves website chat flows out (they are under Settings > Channels > Website chat). */
  channel_scope?: Exclude<FlowChannelScope, 'webchat'>;
  published_version_id?: string | null;
  folder_id?: string | null;
  /** Stage 5: whole-percent click-through rate; null when no tracked link was sent. */
  ctr?: number | null;
  /** The WhatsApp number the flow triggers on; null for every number. */
  whatsapp_config_id?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * The number or Instagram account a flow is tied to, for the list's muted
 * label: its WhatsApp number, else its primary trigger's Instagram account.
 * Null when it runs on every number and account.
 */
export function flowOwner(flow: Pick<FlowRow, 'whatsapp_config_id' | 'trigger_config'>): { kind: 'number' | 'account'; id: string } | null {
  if (flow.whatsapp_config_id) return { kind: 'number', id: flow.whatsapp_config_id };
  const account = (flow.trigger_config as { instagram_account_id?: unknown } | null)?.instagram_account_id;
  return typeof account === 'string' && account ? { kind: 'account', id: account } : null;
}

/** A rule as GET /api/automations returns it (the fields the list reads). */
export interface RuleRow {
  id: string;
  user_id: string;
  name: string;
  description?: string | null;
  trigger_type: string;
  trigger_config?: Record<string, unknown> | null;
  /** Absent on rows from before channels: WhatsApp. */
  channel?: Channel | null;
  is_active: boolean;
  execution_count: number;
  last_executed_at?: string | null;
  created_at: string;
  updated_at: string;
}

/** A sequence as GET /api/sequences returns it. */
export interface SequenceRow {
  id: string;
  name: string;
  /** Batch 7: WhatsApp sequences too (absent on older rows means Instagram). */
  channel?: 'instagram' | 'whatsapp';
  status: 'active' | 'paused' | 'archived';
  subscribers: number;
  messages: number;
  /** Percent (0-100); null until something was sent. */
  open_rate?: number | null;
  ctr?: number | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationItem {
  /** Unique across kinds (`flow:<id>`). */
  key: string;
  kind: AutomationKind;
  id: string;
  name: string;
  description: string | null;
  /** 'any' is a legacy flow that runs on both channels. */
  channel: Channel | 'any';
  status: ItemStatus;
  runs: number;
  /** Flows only: null when no tracked link was sent. */
  ctr: number | null;
  updatedAt: string;
  creatorId: string | null;
  folderId: string | null;
  flow?: FlowRow;
  rule?: RuleRow;
  sequence?: SequenceRow;
}

/** "testing" is a draft flow with test numbers or usernames, the same split the status shows. */
export function displayStatus(flow: Pick<FlowRow, 'status' | 'test_numbers' | 'test_usernames'>): ItemStatus {
  const testers = (flow.test_numbers ?? []).length + (flow.test_usernames ?? []).length;
  return flow.status === 'draft' && testers > 0 ? 'testing' : flow.status;
}

export function flowItem(flow: FlowRow): AutomationItem {
  return {
    key: `flow:${flow.id}`, kind: 'flow', id: flow.id, name: flow.name, description: flow.description,
    channel: flow.channel_scope ?? 'whatsapp', status: displayStatus(flow), runs: flow.execution_count,
    ctr: flow.ctr ?? null, updatedAt: flow.updated_at, creatorId: flow.user_id, folderId: flow.folder_id ?? null, flow,
  };
}

export function ruleItem(rule: RuleRow): AutomationItem {
  return {
    key: `rule:${rule.id}`, kind: 'rule', id: rule.id, name: rule.name, description: rule.description ?? null,
    channel: rule.channel === 'instagram' ? 'instagram' : 'whatsapp',
    status: rule.is_active ? 'active' : rule.execution_count > 0 ? 'paused' : 'draft',
    runs: rule.execution_count, ctr: null, updatedAt: rule.updated_at, creatorId: rule.user_id, folderId: null, rule,
  };
}

export function sequenceItem(sequence: SequenceRow): AutomationItem {
  return {
    key: `sequence:${sequence.id}`, kind: 'sequence', id: sequence.id, name: sequence.name, description: null,
    channel: sequence.channel ?? 'instagram', status: sequence.status === 'active' ? 'active' : sequence.status === 'archived' ? 'archived' : 'paused',
    runs: sequence.subscribers, ctr: sequence.ctr ?? null, updatedAt: sequence.updated_at, creatorId: null, folderId: null, sequence,
  };
}

/** Every row, newest edit first (sequences that were archived are not listed by the API). */
export function automationItems(flows: FlowRow[], rules: RuleRow[], sequences: SequenceRow[]): AutomationItem[] {
  return [...flows.map(flowItem), ...rules.map(ruleItem), ...sequences.map(sequenceItem)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key));
}

const words = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** Name, description and trigger words, lower-cased for the search box. */
export function searchText(item: AutomationItem): string {
  const parts = [item.name, item.description ?? ''];
  if (item.flow) {
    for (const { config } of effectiveTriggers(item.flow)) {
      const cfg = config as Record<string, unknown>;
      parts.push(...words(cfg.keywords), ...words(cfg.refs), String(cfg.template_name ?? ''));
    }
  }
  if (item.rule) parts.push(...words(item.rule.trigger_config?.keywords));
  return parts.join(' ').toLowerCase();
}

/** What a sequence offers the trigger filter (it has no trigger of its own). */
export const SEQUENCE_TRIGGER = 'sequence';

/**
 * What starts a row, as the trigger filter names it: a flow's trigger types
 * (all of them), a rule's trigger type, or SEQUENCE_TRIGGER. A flow and a rule
 * with the same type ('first_inbound_message', 'tag_added') share one entry.
 */
export function triggerKeys(item: AutomationItem): string[] {
  if (item.flow) return [...new Set(effectiveTriggers(item.flow).map((t) => t.trigger_type))];
  if (item.rule) return [item.rule.trigger_type];
  return [SEQUENCE_TRIGGER];
}

/** The trigger filter's options: each channel's trigger keys, sorted (a legacy flow on both channels counts on each). */
export function triggerOptions(items: AutomationItem[]): Record<Channel, string[]> {
  const out: Record<Channel, Set<string>> = { whatsapp: new Set(), instagram: new Set() };
  for (const item of items) {
    const channels: Channel[] = item.channel === 'any' ? ['whatsapp', 'instagram'] : [item.channel];
    for (const channel of channels) for (const key of triggerKeys(item)) out[channel].add(key);
  }
  return { whatsapp: [...out.whatsapp].sort(), instagram: [...out.instagram].sort() };
}

/** The channel and trigger key a trigger filter value ('instagram:ig_comment') names; null for 'all' or anything else. */
export function parseTriggerFilter(value: string): { channel: Channel; key: string } | null {
  const match = /^(whatsapp|instagram):(.+)$/.exec(value);
  return match ? { channel: match[1] as Channel, key: match[2] } : null;
}

/** A post a link belongs to, on one of the workspace's Instagram accounts. */
export interface PostHit { accountId: string; postId: string }

/** How a flow listens on one of these posts: chosen for it, on every post, or not at all. */
export function postFit(item: AutomationItem, hits: readonly PostHit[]): 'chosen' | 'every' | null {
  let every = false;
  for (const { trigger_type, config } of item.flow ? effectiveTriggers(item.flow) : []) {
    if (trigger_type !== 'ig_comment') continue;
    const cfg = config as Partial<IgCommentTriggerConfig>;
    const here = hits.filter((hit) => !cfg.instagram_account_id || cfg.instagram_account_id === hit.accountId);
    if (here.some(({ postId }) => (cfg.post_scope === 'specific' && cfg.media_ids?.includes(postId))
      || (cfg.post_scope === 'next' && cfg.resolved_media_id === postId))) return 'chosen';
    if (cfg.post_scope === 'any' && cfg.any_ad !== true && here.length > 0) every = true;
  }
  return every ? 'every' : null;
}

export interface ItemFilters {
  kind: KindTab;
  status: StatusFilter;
  /** A trigger key (triggerKeys): the flows, rules and sequences that start that way. */
  trigger: FlowTriggerType | string;
  /** 'all', 'none' (top level) or a folder id; folders hold flows only. */
  folder: 'all' | 'none' | string;
  channel: Channel | 'all';
  query: string;
}

export function itemMatches(item: AutomationItem, filters: ItemFilters): boolean {
  if (filters.kind !== 'all' && item.kind !== filters.kind) return false;
  if (filters.status !== 'all' && item.status !== filters.status) return false;
  if (filters.channel !== 'all' && item.channel !== filters.channel && item.channel !== 'any') return false;
  if (filters.trigger !== 'all' && !triggerKeys(item).includes(filters.trigger)) return false;
  if (filters.folder === 'none' && item.folderId) return false;
  if (filters.folder !== 'all' && filters.folder !== 'none' && item.folderId !== filters.folder) return false;
  const needle = filters.query.trim().toLowerCase();
  return !needle || searchText(item).includes(needle);
}

/** How many rows each tab holds (before the other filters, as the prototype counts). */
export function kindCounts(items: AutomationItem[]): Record<KindTab, number> {
  return {
    all: items.length,
    flow: items.filter((i) => i.kind === 'flow').length,
    rule: items.filter((i) => i.kind === 'rule').length,
    sequence: items.filter((i) => i.kind === 'sequence').length,
  };
}

/** Whether the row's Live switch can be used: an archived flow is restored first. */
export function canSwitch(item: AutomationItem): boolean {
  return item.status !== 'archived';
}

/**
 * A problem the list can see without opening the automation (the server checks
 * the full automation again when it goes live): a sequence with no messages
 * has nothing to send.
 */
export function listProblems(item: AutomationItem): number {
  return item.kind === 'sequence' && (item.sequence?.messages ?? 0) === 0 ? 1 : 0;
}

/** The row's status after its Live switch moved (what the server answers, when it says). */
export function statusAfterSwitch(item: AutomationItem, on: boolean, serverStatus?: string | null): ItemStatus {
  if (serverStatus === 'active' || serverStatus === 'paused' || serverStatus === 'draft' || serverStatus === 'archived') {
    return item.flow ? displayStatus({ ...item.flow, status: serverStatus }) : serverStatus;
  }
  return on ? 'active' : 'paused';
}

/** The number of problems in a refusal body ({ issues: [...] }), counting errors only when severities are given. */
export function problemCount(body: unknown): number {
  const issues = body && typeof body === 'object' && Array.isArray((body as { issues?: unknown }).issues)
    ? (body as { issues: Array<{ severity?: unknown }> }).issues : [];
  const errors = issues.filter((issue) => issue && issue.severity !== 'warning');
  return errors.length;
}
