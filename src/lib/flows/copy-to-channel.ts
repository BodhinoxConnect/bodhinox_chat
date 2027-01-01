// P3 row 3: "Copy to the other channel". A flow copied from WhatsApp to
// Instagram (or back) keeps every trigger the target channel offers, in the
// same order, and lists the ones it cannot keep; a trigger is never lost
// silently. Steps are copied as they are: the ones the target channel lacks
// come back as publish-blocking issues (channelScopeIssues), so the copy stays
// a draft until someone replaces them. Pure and client-safe.
import { triggerAvailableOn, type FlowChannelOptions, type FlowTriggerOptions } from '@/lib/channels/capabilities';
import type { Channel } from '@/types';
import { getT } from '@/lib/i18n/translate';
import { effectiveTriggers, type FlowTriggerSource } from './flow-triggers';
import { withoutToFill } from './to-fill';
import type { FlowTriggerConfig, FlowTriggerType } from './types';
import { channelScopeIssues, extraTriggerIssues, type ValidationIssue } from './validate';

const tSection = getT('Flows.channelSection');
const tNames = getT('Channels.names');
const tList = getT('AutomationList');

/** Config keys that tie a trigger to an Instagram account or its stories; meaningless on WhatsApp. */
const INSTAGRAM_ONLY_CONFIG = ['instagram_account_id', 'skip_story_replies'] as const;

export interface ChannelTriggerCopy {
  trigger_type: FlowTriggerType;
  trigger_config: Record<string, unknown>;
  extra_triggers: FlowTriggerConfig[];
  /** Source triggers the target channel does not offer, in source order. */
  dropped: FlowTriggerType[];
}

/** A trigger's config as the target channel reads it (a copy; the source is untouched). */
function configFor(config: object, target: Channel): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  if (target !== 'whatsapp') return out;
  for (const key of INSTAGRAM_ONLY_CONFIG) delete out[key];
  return withoutToFill(out, INSTAGRAM_ONLY_CONFIG);
}

/**
 * The copy's triggers on `target`: each source trigger (primary, then extras)
 * the target channel offers is kept under the same type, the first one as the
 * primary. With none left the copy starts by hand ('manual', on every
 * channel), so it still saves and runs nothing until someone picks a trigger.
 */
export function triggersForChannel(source: FlowTriggerSource, target: Channel, opts: FlowTriggerOptions = {}): ChannelTriggerCopy {
  const kept: FlowTriggerConfig[] = [];
  const dropped: FlowTriggerType[] = [];
  for (const trigger of effectiveTriggers(source)) {
    if (triggerAvailableOn(trigger.trigger_type, target, opts)) {
      kept.push({ trigger_type: trigger.trigger_type, config: configFor(trigger.config, target) } as FlowTriggerConfig);
    } else {
      dropped.push(trigger.trigger_type);
    }
  }
  const [primary, ...extras] = kept;
  return {
    trigger_type: primary?.trigger_type ?? 'manual',
    trigger_config: (primary?.config ?? {}) as Record<string, unknown>,
    extra_triggers: extras,
    dropped,
  };
}

/**
 * What the copy still needs before it can be published on `target`: one
 * warning per dropped trigger and per product step copied to Instagram, then the channel's step and trigger issues
 * (an unsupported step is an error, so publishing refuses the copy).
 */
export function copyIssues(
  target: Channel,
  copy: Pick<ChannelTriggerCopy, 'trigger_type' | 'extra_triggers' | 'dropped'>,
  nodes: ReadonlyArray<{ node_key: string; node_type: string; config: unknown }>,
  opts: FlowChannelOptions = {},
): ValidationIssue[] {
  const channel = tNames(target);
  const dropped: ValidationIssue[] = copy.dropped.map((trigger) => ({
    severity: 'warning', scope: 'trigger', field: 'trigger_type', message: tSection('triggerDropped', { trigger, channel }),
  }));
  const nodeInputs = nodes.map((n) => ({
    node_key: n.node_key,
    node_type: n.node_type,
    config: n.config && typeof n.config === 'object' && !Array.isArray(n.config) ? (n.config as Record<string, unknown>) : {},
  }));
  // Backlog 304: on Instagram the step is a card from the shop, without the WhatsApp step's texts. Without the switch it is an error already.
  const products: ValidationIssue[] = target === 'instagram' && opts.productCards
    ? nodeInputs.filter((n) => n.node_type === 'send_product').map((n) => ({ severity: 'warning', scope: 'node', node_key: n.node_key, field: 'product_retailer_id',
      message: tList('convertedProduct') }))
    : [];
  return [
    ...dropped,
    ...channelScopeIssues(target, copy.trigger_type, nodeInputs, opts),
    ...products,
    ...extraTriggerIssues({ trigger_type: copy.trigger_type, extra_triggers: copy.extra_triggers, channel_scope: target }),
  ];
}
