// Stage 5: the triggers a flow listens on. Pure and client-safe.
//
// A flow has one primary trigger (flows.trigger_type / trigger_config) and, on
// Instagram, up to FLOW_TRIGGER_LIMITS.extraTriggers more in
// flows.extra_triggers (COMBINABLE_TRIGGERS only). The engine (5B), the
// builder's trigger stack (5C) and the automation list (5F) all read the list
// through effectiveTriggers so the primary always comes first and a malformed
// stored entry is skipped instead of breaking a caller.
import { FLOW_TRIGGER_TYPES, type FlowTriggerConfig, type FlowTriggerType } from './types';

/** The fields of a flow (or a flow_versions snapshot) that carry its triggers. */
export interface FlowTriggerSource {
  trigger_type: FlowTriggerType | string;
  trigger_config: unknown;
  extra_triggers?: unknown;
}

const isTriggerType = (value: unknown): value is FlowTriggerType =>
  typeof value === 'string' && (FLOW_TRIGGER_TYPES as readonly string[]).includes(value);

const configOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * The primary trigger first, then each well-formed `extra_triggers` entry in
 * stored order. An entry with an unknown type, or one that repeats the
 * primary's type with the same config, is skipped. A flow without extra
 * triggers (every flow before Stage 5) yields exactly its primary trigger.
 */
export function effectiveTriggers(flow: FlowTriggerSource): FlowTriggerConfig[] {
  const out: FlowTriggerConfig[] = [];
  if (isTriggerType(flow.trigger_type)) {
    out.push({ trigger_type: flow.trigger_type, config: configOf(flow.trigger_config) } as FlowTriggerConfig);
  }
  const extras = Array.isArray(flow.extra_triggers) ? flow.extra_triggers : [];
  const seen = new Set(out.map((t) => `${t.trigger_type}:${JSON.stringify(t.config)}`));
  for (const entry of extras) {
    const item = configOf(entry);
    if (!isTriggerType(item.trigger_type)) continue;
    const trigger = { trigger_type: item.trigger_type, config: configOf(item.config) } as FlowTriggerConfig;
    const key = `${trigger.trigger_type}:${JSON.stringify(trigger.config)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trigger);
  }
  return out;
}

/** The distinct trigger types a flow listens on, primary first. */
export function effectiveTriggerTypes(flow: FlowTriggerSource): FlowTriggerType[] {
  return [...new Set(effectiveTriggers(flow).map((t) => t.trigger_type))];
}

/**
 * The kinds of start whose flows have an order (A06), first asked first, as triggers.ts byPrecedence asks them; a tap on a
 * template's button and on any other button is one. Comments have their own ranking (comment-matching.ts). Runs beside the
 * chat (tag, date, event) have none, and among keywords matched by meaning the AI picks.
 */
export const ORDER_KINDS = [
  'ig_comment', 'ig_live_comment', 'order_received', 'ad_click', 'ig_ref', 'button_reply', 'ig_story_mention', 'ig_share_to_story',
  'ig_shared_post', 'ig_story_reply', 'keyword', 'contact_created', 'first_inbound_message', 'outside_hours', 'default_reply',
] as const satisfies readonly FlowTriggerType[];
export type OrderKind = (typeof ORDER_KINDS)[number];

/** The ORDER_KINDS entry a trigger is asked in, or null when it has no order. */
export function orderKind({ trigger_type, config }: FlowTriggerConfig): OrderKind | null {
  if (trigger_type === 'keyword' && (config as { match_type?: unknown }).match_type === 'intent') return null;
  const type = trigger_type === 'template_reply' ? 'button_reply' : trigger_type;
  return ORDER_KINDS.find((kind) => kind === type) ?? null;
}
