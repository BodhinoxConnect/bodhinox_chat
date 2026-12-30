// V1 P3 row 10b: "Copy to a flow". Turns one rule (automations + automation_steps)
// into the trigger and step graph of a DRAFT flow, following the Rules-into-Flows
// parity table (docs/v1-ui/rules-into-flows-parity.md). Pure and client-safe:
// the route (src/app/api/automations/[id]/copy-to-flow) writes the result and runs
// the normal publish validator over it. The rule itself is never changed.
//
// Nothing is dropped silently: every trigger, step or setting that does not map
// one to one comes back in `issues` (a code the UI translates), and a step that
// cannot be built at all leaves a node the publish validator refuses, so the
// draft cannot go live until someone fixes it.
import { triggerAvailableOn } from '@/lib/channels/capabilities';
import { FLOW_TRIGGER_TYPES, type FlowTriggerType } from '@/lib/flows/types';
import type { Channel } from '@/types';
import { withoutEndSteps } from '@/lib/flows/end-steps';

export interface RuleSource {
  name: string;
  trigger_type: string;
  trigger_config: unknown;
  /** automations.channel; anything but 'instagram' is WhatsApp. */
  channel?: unknown;
}

export interface RuleStepSource {
  id: string;
  parent_step_id: string | null;
  branch: string | null;
  step_type: string;
  step_config: unknown;
  position: number;
}

export interface DraftNode {
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
}

/** Why something needs attention after the copy. The UI translates each code (Automations.copyToFlow.issues). */
export type CopyIssueCode =
  /** The rule's trigger has no flow trigger on this channel (yet): the draft starts by hand. */
  | 'triggerUnavailable'
  /** A scheduled rule without an audience (webhook-only): a flow schedule needs one. */
  | 'scheduleNeedsAudience'
  /** A step type flows do not have. */
  | 'stepUnknown'
  /** The rule sends buttons or a list without waiting; a flow waits for the tap before the next step. */
  | 'buttonsWait'
  /** Media on a button or list message is not part of the flow step; add it back by hand. */
  | 'mediaDropped'
  /** A link, rule or flow action on a button is not copied (the flow routes a tap to the next step). */
  | 'buttonActionDropped'
  /** {{message.text}} has no flow placeholder; save the answer to a variable instead. */
  | 'messageTextPlaceholder'
  /** A team notice's placeholder ({{contact.name}}, {{automation.name}}) is not filled in a flow's note. */
  | 'noticePlaceholder'
  /** A message-content condition: a flow tests the trigger keyword or a saved answer instead. The condition is left empty. */
  | 'conditionMessageContent'
  /** A contact-field condition on a column a flow condition does not offer. The condition is left empty. */
  | 'conditionFieldUnknown'
  /** A condition the copy could not read. The condition is left empty. */
  | 'conditionInvalid'
  /** A header that looks like a secret had a typed value: it is not copied in plain text. */
  | 'webhookSecretHeader'
  /** The rule sent the trigger details as the body; the flow's API request sends the body you write. */
  | 'webhookNoBody';

export interface CopyIssue {
  code: CopyIssueCode;
  /** The rule trigger or step type the issue is about. */
  subject: string;
  /** The draft step it points at, when there is one. */
  node_key?: string;
  /** Extra detail for the message (a header name, a field). Never customer content. */
  detail?: string;
}

/** One rule trigger or step and the flow trigger or step it became. */
export interface CopyMapping {
  kind: 'trigger' | 'step';
  from: string;
  to: string;
}

export interface FlowDraft {
  trigger_type: string;
  trigger_config: Record<string, unknown>;
  channel_scope: Channel;
  entry_node_id: string;
  nodes: DraftNode[];
  mapped: CopyMapping[];
  issues: CopyIssue[];
}

/**
 * Rule trigger -> flow trigger, from the parity table. The three marked "10a"
 * arrive with the Rules-into-Flows engine; until the flow side has them the copy
 * starts by hand and says so (`triggerUnavailable`).
 */
export const RULE_TRIGGER_TO_FLOW: Readonly<Record<string, string>> = {
  new_message_received: 'message_received',
  first_inbound_message: 'first_inbound_message',
  keyword_match: 'keyword',
  new_contact_created: 'contact_created',
  conversation_assigned: 'conversation_assigned',
  tag_added: 'tag_added',
  tag_removed: 'tag_removed',
  field_changed: 'field_changed',
  time_based: 'schedule',
  interactive_reply: 'button_reply',
  ad_click: 'ad_click',
  appointment_booked: 'appointment_booked',
  appointment_cancelled: 'appointment_cancelled',
  appointment_rescheduled: 'appointment_rescheduled',
  appointment_completed: 'appointment_completed',
  appointment_no_show: 'appointment_no_show',
  order_created: 'order_created',
  order_paid: 'order_paid',
  order_shipped: 'order_shipped',
  order_delivered: 'order_delivered',
  order_returned: 'order_returned',
  payment_received: 'payment_received',
  payment_failed: 'payment_failed',
  refund_completed: 'refund_completed',
  form_submitted: 'form_submitted',
  deal_stage_changed: 'deal_stage_changed',
  cart_abandoned: 'cart_abandoned',
};

/** Rule step -> flow step (node type, or `actions:<action>` for an Actions step). */
export const RULE_STEP_TO_FLOW: Readonly<Record<string, string>> = {
  send_message: 'send_message',
  send_buttons: 'send_buttons',
  send_list: 'send_list',
  send_template: 'send_template',
  add_tag: 'set_tag',
  remove_tag: 'set_tag',
  assign_conversation: 'assign_agent',
  update_contact_field: 'set_attribute',
  create_deal: 'actions:create_deal',
  move_deal_stage: 'actions:move_deal_stage',
  wait: 'smart_delay',
  condition: 'condition',
  send_webhook: 'api_request',
  close_conversation: 'actions:set_conversation_status',
  notify_team: 'actions:notify_team',
  start_flow: 'actions:start_flow',
};

/** Contact columns a flow `contact_field` condition reads. */
const FLOW_CONTACT_FIELDS = new Set(['name', 'email', 'phone', 'company']);
/** Header names whose typed value is treated as a secret (never copied in plain text). */
const SECRET_HEADER = /auth|token|secret|key|cookie|password|signature/i;
const PLACEHOLDER = /\{\{[^}]*\}\}/;
const MESSAGE_TEXT = /\{\{\s*message\.text\s*\}\}/;
const END_KEY = 'end';

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** Whether the flow side has this trigger on `channel` (the 10a triggers appear once its engine lands). */
export function flowTriggerReady(type: string, channel: Channel): boolean {
  return (FLOW_TRIGGER_TYPES as readonly string[]).includes(type) && triggerAvailableOn(type as FlowTriggerType, channel);
}

/** The flow trigger config for a rule trigger's config. */
function triggerConfig(ruleType: string, raw: Record<string, unknown>): Record<string, unknown> {
  switch (ruleType) {
    case 'keyword_match':
      return {
        keywords: strings(raw.keywords),
        match_type: raw.match_type === 'exact' || raw.match_type === 'word' ? raw.match_type : 'contains',
        ...(raw.case_sensitive === true ? { case_sensitive: true } : {}),
      };
    case 'tag_added':
    case 'tag_removed':
      return { tag_id: str(raw.tag_id) };
    case 'field_changed':
      return { field: str(raw.field) };
    case 'conversation_assigned':
      return typeof raw.agent_id === 'string' ? { agent_id: raw.agent_id } : {};
    case 'interactive_reply':
      return { reply_ids: strings(raw.reply_ids) };
    case 'time_based':
      return {
        schedule: str(raw.schedule),
        ...(typeof raw.timezone === 'string' && raw.timezone ? { timezone: raw.timezone } : {}),
        audience: obj(raw.audience),
        ...(raw.once_per_contact === true ? { once_per_contact: true } : {}),
      };
    case 'new_message_received':
    case 'first_inbound_message':
    case 'new_contact_created':
      return {};
    default:
      // The event feed's filters (ad_ids, service_ids, source, form_id, pipeline_id, to_stage_id)
      // share their names and shapes on both sides.
      return { ...raw };
  }
}

/** Steps of one scope (top level or one branch of a condition), in run order. */
function scope(steps: readonly RuleStepSource[], parent: string | null, branch: 'yes' | 'no' | null): RuleStepSource[] {
  return steps
    .filter((s) => (s.parent_step_id ?? null) === parent && (parent === null || (s.branch ?? 'yes') === branch))
    .sort((a, b) => a.position - b.position);
}

/**
 * Builds the draft. `channel` is the rule's section; the flow lands in the same
 * one. Steps run in order, a failing step ends the run (as a rule), and a
 * condition's two branches both continue to the step after it, as the rules
 * engine climbs back out of a branch.
 */
export function ruleToFlowDraft(rule: RuleSource, steps: readonly RuleStepSource[]): FlowDraft {
  const channel: Channel = rule.channel === 'instagram' ? 'instagram' : 'whatsapp';
  const mapped: CopyMapping[] = [];
  const issues: CopyIssue[] = [];
  const nodes: DraftNode[] = [];
  let counter = 0;
  const nextKey = () => `step_${++counter}`;

  // ---- trigger ----
  const raw = obj(rule.trigger_config);
  const wanted = RULE_TRIGGER_TO_FLOW[rule.trigger_type];
  let trigger_type = 'manual';
  let trigger_config: Record<string, unknown> = {};
  if (wanted && flowTriggerReady(wanted, channel)) {
    if (rule.trigger_type === 'time_based' && Object.keys(obj(raw.audience)).length === 0) {
      issues.push({ code: 'scheduleNeedsAudience', subject: rule.trigger_type });
    } else {
      trigger_type = wanted;
      trigger_config = triggerConfig(rule.trigger_type, raw);
      mapped.push({ kind: 'trigger', from: rule.trigger_type, to: wanted });
    }
  } else {
    issues.push({ code: 'triggerUnavailable', subject: rule.trigger_type });
  }

  const flagText = (text: string, subject: string, key: string) => {
    if (MESSAGE_TEXT.test(text)) issues.push({ code: 'messageTextPlaceholder', subject, node_key: key });
  };

  /** The flow node for one rule step, continuing to `next`. Null when the step has no flow form. */
  const stepNode = (step: RuleStepSource, key: string, next: string): DraftNode | null => {
    const cfg = obj(step.step_config);
    const type = step.step_type;
    const node = (node_type: string, config: Record<string, unknown>): DraftNode => ({ node_key: key, node_type, config });
    const actions = (action: Record<string, unknown>) => node('actions', { actions: [action], next_node_key: next });
    switch (type) {
      case 'send_message': {
        flagText(str(cfg.text), type, key);
        return node('send_message', { text: str(cfg.text), next_node_key: next });
      }
      case 'send_buttons':
      case 'send_list': {
        const body = str(cfg.body);
        flagText(body, type, key);
        if (cfg.media) issues.push({ code: 'mediaDropped', subject: type, node_key: key });
        if (cfg.wait_for_reply !== true) issues.push({ code: 'buttonsWait', subject: type, node_key: key });
        const extras = {
          ...(str(cfg.header) ? { header_text: str(cfg.header) } : {}),
          ...(str(cfg.footer) ? { footer_text: str(cfg.footer) } : {}),
        };
        if (type === 'send_buttons') {
          const buttons = Array.isArray(cfg.buttons) ? cfg.buttons.map(obj) : [];
          if (buttons.some((b) => b.action)) issues.push({ code: 'buttonActionDropped', subject: type, node_key: key });
          return node('send_buttons', {
            text: body, ...extras,
            buttons: buttons.map((b) => ({ reply_id: str(b.id), title: str(b.title), next_node_key: next })),
          });
        }
        const sections = Array.isArray(cfg.sections) ? cfg.sections.map(obj) : [];
        return node('send_list', {
          text: body, button_label: str(cfg.button_label), ...extras,
          sections: sections.map((s) => ({
            ...(str(s.title) ? { title: str(s.title) } : {}),
            rows: (Array.isArray(s.rows) ? s.rows.map(obj) : []).map((r) => ({
              reply_id: str(r.id), title: str(r.title),
              ...(str(r.description) ? { description: str(r.description) } : {}),
              next_node_key: next,
            })),
          })),
        });
      }
      case 'send_template': {
        // The rules engine sends variables in numeric key order ({{1}}, {{2}}, ... {{10}}).
        const vars = obj(cfg.variables);
        const ordered = Object.keys(vars).sort((a, b) => {
          const na = Number(a), nb = Number(b);
          if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
          if (Number.isFinite(na)) return -1;
          if (Number.isFinite(nb)) return 1;
          return a.localeCompare(b);
        }).map((k) => String(vars[k] ?? ''));
        ordered.forEach((v) => flagText(v, type, key));
        return node('send_template', {
          template_name: str(cfg.template_name),
          ...(str(cfg.language) ? { language: str(cfg.language) } : {}),
          ...(ordered.length ? { body_params: ordered } : {}),
          next_node_key: next,
        });
      }
      case 'add_tag':
      case 'remove_tag':
        return node('set_tag', { mode: type === 'add_tag' ? 'add' : 'remove', tag_id: str(cfg.tag_id), next_node_key: next });
      case 'assign_conversation':
        return node('assign_agent', {
          mode: cfg.mode === 'specific' ? 'specific' : 'round_robin',
          ...(str(cfg.agent_id) ? { agent_id: str(cfg.agent_id) } : {}),
          next_node_key: next,
        });
      case 'update_contact_field': {
        const field = str(cfg.field);
        const value = str(cfg.value);
        flagText(value, type, key);
        const custom = field.startsWith('custom:');
        return node('set_attribute', {
          target: custom ? 'custom_field' : 'contact_field',
          key: custom ? field.slice('custom:'.length) : field,
          value,
          next_node_key: next,
        });
      }
      case 'create_deal':
        return actions({
          type: 'create_deal', pipeline_id: str(cfg.pipeline_id), stage_id: str(cfg.stage_id), title: str(cfg.title),
          ...(typeof cfg.value === 'number' ? { value: cfg.value } : {}),
        });
      case 'move_deal_stage':
        return actions({
          type: 'move_deal_stage', pipeline_id: str(cfg.pipeline_id), stage_id: str(cfg.stage_id),
          ...(cfg.status === 'won' || cfg.status === 'lost' ? { status: cfg.status } : {}),
        });
      case 'close_conversation':
        return actions({ type: 'set_conversation_status', status: 'closed' });
      case 'notify_team': {
        const text = str(cfg.text);
        if (PLACEHOLDER.test(text)) issues.push({ code: 'noticePlaceholder', subject: type, node_key: key });
        return actions({ type: 'notify_team', target: cfg.audience === 'admins' ? 'admins' : 'assignee', ...(text ? { note: text } : {}) });
      }
      case 'start_flow':
        return actions({ type: 'start_flow', flow_id: str(cfg.flow_id) });
      case 'wait': {
        const unit = cfg.unit === 'hours' || cfg.unit === 'days' ? cfg.unit : 'minutes';
        return node('smart_delay', { mode: 'duration', amount: typeof cfg.amount === 'number' ? cfg.amount : 0, unit, next_node_key: next });
      }
      case 'send_webhook': {
        const headers: Array<{ key: string; value: string }> = [];
        for (const [name, value] of Object.entries(obj(cfg.headers))) {
          const text = String(value ?? '');
          // A typed secret stays in the rule only; a {{workspace.*}} reference is copied (the route
          // asks for an admin when it names a secret workspace value, as a flow copy does).
          if (SECRET_HEADER.test(name) && !PLACEHOLDER.test(text)) {
            issues.push({ code: 'webhookSecretHeader', subject: type, node_key: key, detail: name });
            continue;
          }
          headers.push({ key: name, value: text });
        }
        const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(str(cfg.method)) ? str(cfg.method) : 'POST';
        const body = str(cfg.body_template);
        flagText(body, type, key);
        if (!body && method !== 'GET' && method !== 'DELETE') issues.push({ code: 'webhookNoBody', subject: type, node_key: key });
        const mappings = Array.isArray(cfg.mappings) ? cfg.mappings.map(obj).map((m) => ({ path: str(m.path), var_key: str(m.var_key) })) : [];
        return node('api_request', {
          method, url: str(cfg.url),
          ...(headers.length ? { headers } : {}),
          ...(body ? { body } : {}),
          ...(mappings.length ? { mappings } : {}),
          // A rule's webhook step continues on a 2xx reply and ends the run on anything else.
          routes: [{ status: '2xx', next_node_key: next }],
          fallback_next: END_KEY,
        });
      }
      default:
        return null;
    }
  };

  /** A condition step's flow rule; null (an empty condition the validator refuses) when it has none. */
  const conditionRule = (step: RuleStepSource, key: string): Record<string, unknown> | null => {
    const cfg = obj(step.step_config);
    const operand = str(cfg.operand);
    switch (cfg.subject) {
      case 'tag_presence':
        if (!operand) break;
        return { rules: [{ subject: 'tag', subject_key: operand, operator: 'present' }], match: 'all' };
      case 'contact_field':
        if (!FLOW_CONTACT_FIELDS.has(operand)) {
          issues.push({ code: 'conditionFieldUnknown', subject: 'condition', node_key: key, detail: operand || undefined });
          return null;
        }
        return { rules: [{ subject: 'contact_field', subject_key: operand, operator: 'equals', value: str(cfg.value) }], match: 'all' };
      case 'time_of_day': {
        const [from, to] = operand.split('-').map((part) => part.trim());
        if (!from || !to) break;
        return {
          rules: [{ subject: 'time', subject_key: '', operator: 'between', value: from, value2: to }], match: 'all',
          ...(str(cfg.timezone) ? { timezone: str(cfg.timezone) } : {}),
        };
      }
      case 'message_content':
        issues.push({ code: 'conditionMessageContent', subject: 'condition', node_key: key });
        return null;
    }
    issues.push({ code: 'conditionInvalid', subject: 'condition', node_key: key });
    return null;
  };

  /** Builds one scope's steps back to front; returns the key of its first node (or `next` when empty). */
  const build = (parent: string | null, branch: 'yes' | 'no' | null, next: string): string => {
    const list = scope(steps, parent, branch);
    // Keys in run order, so the draft reads step_1, step_2, ... from the top.
    const keys = list.map(() => nextKey());
    let cursor = next;
    for (let i = list.length - 1; i >= 0; i--) {
      const step = list[i];
      const key = keys[i];
      if (step.step_type === 'condition') {
        const yes = build(step.id, 'yes', cursor);
        const no = build(step.id, 'no', cursor);
        const rule = conditionRule(step, key);
        nodes.push({ node_key: key, node_type: 'condition', config: { ...(rule ?? {}), true_next: yes, false_next: no } });
        mapped.push({ kind: 'step', from: 'condition', to: 'condition' });
        cursor = key;
        continue;
      }
      const made = stepNode(step, key, cursor);
      if (!made) {
        issues.push({ code: 'stepUnknown', subject: step.step_type });
        continue;
      }
      nodes.push(made);
      mapped.push({ kind: 'step', from: step.step_type, to: RULE_STEP_TO_FLOW[step.step_type] ?? made.node_type });
      cursor = key;
    }
    return cursor;
  };

  const first = build(null, null, END_KEY);
  nodes.push({ node_key: 'start', node_type: 'start', config: { next_node_key: first } });
  nodes.push({ node_key: END_KEY, node_type: 'end', config: {} });
  // Run order: start, the steps as the rule lists them, end.
  const order = (k: string) => (k === 'start' ? -1 : k === END_KEY ? Number.MAX_SAFE_INTEGER : Number(k.slice('step_'.length)));
  nodes.sort((a, b) => order(a.node_key) - order(b.node_key));
  // The steps were built back to front: the trigger first, then the steps in run order.
  const ordered = [...mapped.filter((m) => m.kind === 'trigger'), ...mapped.filter((m) => m.kind === 'step').reverse()];
  // The End step is optional: the last step ends the run (end-steps.ts keeps it only for a rule with no steps).
  return { trigger_type, trigger_config, channel_scope: channel, entry_node_id: 'start', nodes: withoutEndSteps(nodes, 'start'), mapped: ordered, issues };
}

/** Whether a draft's API request steps name one of the workspace's secret values (admin only, as for a flow copy). */
export function draftUsesSecrets(nodes: readonly DraftNode[], secretKeys: ReadonlySet<string>): boolean {
  if (!secretKeys.size) return false;
  for (const n of nodes) {
    if (n.node_type !== 'api_request') continue;
    const text = JSON.stringify([n.node_type, n.config.headers ?? [], n.config.body ?? '', n.config.url ?? '']);
    for (const match of text.matchAll(/\{\{\s*workspace\.([a-z][a-z0-9_]*)\s*\}\}/g)) {
      if (secretKeys.has(match[1])) return true;
    }
  }
  return false;
}
