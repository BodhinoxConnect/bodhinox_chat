import { describe, expect, it } from 'vitest';
import { FLOW_TRIGGER_TYPES } from '@/lib/flows/types';
import { validateFlowForActivation } from '@/lib/flows/validate';
import type { AutomationStepType, AutomationTriggerType } from '@/types';
import {
  RULE_STEP_TO_FLOW, RULE_TRIGGER_TO_FLOW, draftUsesSecrets, flowTriggerReady, ruleToFlowDraft,
  type FlowDraft, type RuleStepSource,
} from './copy-to-flow';

const TAG = '11111111-1111-4111-8111-111111111111';
const TAG2 = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const PIPE = '44444444-4444-4444-8444-444444444444';
const STAGE = '55555555-5555-4555-8555-555555555555';
const FLOW = '66666666-6666-4666-8666-666666666666';

let ids = 0;
const step = (step_type: string, step_config: Record<string, unknown>, extra: Partial<RuleStepSource> = {}): RuleStepSource =>
  ({ id: `s${++ids}`, parent_step_id: null, branch: null, step_type, step_config, position: extra.position ?? ids, ...extra });
const rule = (trigger_type: string, trigger_config: Record<string, unknown> = {}, channel = 'whatsapp') =>
  ({ name: 'Welcome', trigger_type, trigger_config, channel });
const node = (draft: FlowDraft, key: string) => draft.nodes.find((n) => n.node_key === key);
const validate = (draft: FlowDraft) => validateFlowForActivation(
  { name: 'Welcome (flow)', trigger_type: draft.trigger_type as never, trigger_config: draft.trigger_config,
    entry_node_id: draft.entry_node_id, channel_scope: draft.channel_scope },
  draft.nodes,
);
const errors = (draft: FlowDraft) => validate(draft).filter((i) => i.severity === 'error');

// Every rule trigger and step type (src/types), so a new one cannot skip the parity table.
const RULE_TRIGGERS = Object.keys({
  new_message_received: 1, first_inbound_message: 1, keyword_match: 1, new_contact_created: 1, conversation_assigned: 1,
  tag_added: 1, time_based: 1, interactive_reply: 1, ad_click: 1, appointment_booked: 1, appointment_cancelled: 1,
  appointment_rescheduled: 1, appointment_completed: 1, appointment_no_show: 1, order_created: 1, order_paid: 1,
  order_shipped: 1, order_delivered: 1, order_returned: 1, payment_received: 1, payment_failed: 1, refund_completed: 1, form_submitted: 1, deal_stage_changed: 1,
  cart_abandoned: 1, tag_removed: 1, field_changed: 1,
} satisfies Record<AutomationTriggerType, 1>);
const RULE_STEPS = Object.keys({
  send_message: 1, send_buttons: 1, send_list: 1, send_template: 1, add_tag: 1, remove_tag: 1, assign_conversation: 1,
  update_contact_field: 1, create_deal: 1, wait: 1, condition: 1, send_webhook: 1, close_conversation: 1, notify_team: 1,
  start_flow: 1, move_deal_stage: 1,
} satisfies Record<AutomationStepType, 1>);

describe('the parity table', () => {
  it('names a flow trigger for every rule trigger and a flow step for every rule step', () => {
    expect(Object.keys(RULE_TRIGGER_TO_FLOW).sort()).toEqual([...RULE_TRIGGERS].sort());
    expect(Object.keys(RULE_STEP_TO_FLOW).sort()).toEqual([...RULE_STEPS].sort());
  });

  it.each(RULE_TRIGGERS)('copies the %s trigger, or says it cannot yet', (type) => {
    const config: Record<string, unknown> = type === 'time_based'
      ? { schedule: '0 9 * * 1', timezone: 'Asia/Kolkata', audience: { type: 'all' }, once_per_contact: true }
      : type === 'keyword_match' ? { keywords: ['price'], match_type: 'word', case_sensitive: true }
        : type === 'interactive_reply' ? { reply_ids: ['yes'] }
          : type === 'tag_added' || type === 'tag_removed' ? { tag_id: TAG }
            : type === 'field_changed' ? { field: 'email' } : {};
    const draft = ruleToFlowDraft(rule(type, config), []);
    const wanted = RULE_TRIGGER_TO_FLOW[type];
    if (flowTriggerReady(wanted, 'whatsapp')) {
      expect(draft.trigger_type).toBe(wanted);
      expect(draft.mapped[0]).toEqual({ kind: 'trigger', from: type, to: wanted });
      expect(draft.issues).toEqual([]);
    } else {
      // The flow side does not have it yet (the Rules-into-Flows engine adds it): the draft starts by hand.
      expect((FLOW_TRIGGER_TYPES as readonly string[]).includes(wanted)).toBe(false);
      expect(draft.trigger_type).toBe('manual');
      expect(draft.issues).toEqual([{ code: 'triggerUnavailable', subject: type }]);
    }
  });

  it('keeps the keyword, tag, field, assignment, ad and event filters', () => {
    expect(ruleToFlowDraft(rule('keyword_match', { keywords: ['price', 7], match_type: 'word', case_sensitive: true }), []).trigger_config)
      .toEqual({ keywords: ['price'], match_type: 'word', case_sensitive: true });
    expect(ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'], match_type: 'bogus' }), []).trigger_config)
      .toEqual({ keywords: ['hi'], match_type: 'contains' });
    expect(ruleToFlowDraft(rule('tag_added', { tag_id: TAG }), []).trigger_config).toEqual({ tag_id: TAG });
    expect(ruleToFlowDraft(rule('field_changed', { field: 'custom:abc' }), []).trigger_config).toEqual({ field: 'custom:abc' });
    expect(ruleToFlowDraft(rule('conversation_assigned', { agent_id: AGENT }), []).trigger_config).toEqual({ agent_id: AGENT });
    expect(ruleToFlowDraft(rule('ad_click', { ad_ids: ['123'] }), []).trigger_config).toEqual({ ad_ids: ['123'] });
    expect(ruleToFlowDraft(rule('deal_stage_changed', { pipeline_id: PIPE, to_stage_id: STAGE }), []).trigger_config)
      .toEqual({ pipeline_id: PIPE, to_stage_id: STAGE });
    expect(ruleToFlowDraft(rule('appointment_booked', { service_ids: [STAGE] }), []).trigger_config).toEqual({ service_ids: [STAGE] });
  });

  it('refuses a schedule without an audience instead of guessing one', () => {
    const draft = ruleToFlowDraft(rule('time_based', { schedule: '0 9 * * *' }), []);
    expect(draft.trigger_type).toBe('manual');
    expect(draft.issues.map((i) => i.code)).toEqual(
      flowTriggerReady('schedule', 'whatsapp') ? ['scheduleNeedsAudience'] : ['triggerUnavailable']);
  });

  it('keeps an Instagram rule on Instagram and refuses a WhatsApp-only trigger there', () => {
    const draft = ruleToFlowDraft(rule('order_created', {}, 'instagram'), []);
    expect(draft.channel_scope).toBe('instagram');
    if (!flowTriggerReady('order_created', 'instagram')) expect(draft.issues[0].code).toBe('triggerUnavailable');
    expect(ruleToFlowDraft(rule('keyword_match', { keywords: ['x'] }, 'bogus'), []).channel_scope).toBe('whatsapp');
  });
});

describe('steps', () => {
  it('copies every step in run order to the flow step the table names', () => {
    const steps = [
      step('send_message', { text: 'Hi {{vars.name}}' }, { position: 0 }),
      step('send_template', { template_name: 'promo', language: 'en', variables: { '10': 'ten', '2': 'two', '1': 'one' } }, { position: 1 }),
      step('add_tag', { tag_id: TAG }, { position: 2 }),
      step('remove_tag', { tag_id: TAG2 }, { position: 3 }),
      step('assign_conversation', { mode: 'specific', agent_id: AGENT }, { position: 4 }),
      step('update_contact_field', { field: 'custom:abc', value: '{{vars.x}}' }, { position: 5 }),
      step('update_contact_field', { field: 'email', value: 'a@b.c' }, { position: 6 }),
      step('create_deal', { pipeline_id: PIPE, stage_id: STAGE, title: 'Lead', value: 5 }, { position: 7 }),
      step('move_deal_stage', { pipeline_id: PIPE, stage_id: STAGE, status: 'won' }, { position: 8 }),
      step('close_conversation', {}, { position: 9 }),
      step('notify_team', { audience: 'admins', text: 'New lead' }, { position: 10 }),
      step('start_flow', { flow_id: FLOW }, { position: 11 }),
      step('wait', { amount: 2, unit: 'hours' }, { position: 12 }),
    ];
    const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'] }), steps);
    expect(draft.issues).toEqual([]);
    expect(draft.entry_node_id).toBe('start');
    expect(draft.nodes.map((n) => [n.node_key, n.node_type])).toEqual([
      ['start', 'start'], ['step_1', 'send_message'], ['step_2', 'send_template'], ['step_3', 'set_tag'], ['step_4', 'set_tag'],
      ['step_5', 'assign_agent'], ['step_6', 'set_attribute'], ['step_7', 'set_attribute'], ['step_8', 'actions'],
      ['step_9', 'actions'], ['step_10', 'actions'], ['step_11', 'actions'], ['step_12', 'actions'], ['step_13', 'smart_delay'],
    ]);
    // Each step continues to the next; the last has no next step (the run ends there: no End step).
    expect(node(draft, 'start')!.config.next_node_key).toBe('step_1');
    for (let i = 1; i < 13; i++) expect(node(draft, `step_${i}`)!.config.next_node_key).toBe(`step_${i + 1}`);
    expect(node(draft, 'step_13')!.config).toEqual({ mode: 'duration', amount: 2, unit: 'hours', next_node_key: '' });
    // Template values in the rules engine's numeric order.
    expect(node(draft, 'step_2')!.config.body_params).toEqual(['one', 'two', 'ten']);
    expect(node(draft, 'step_3')!.config).toMatchObject({ mode: 'add', tag_id: TAG });
    expect(node(draft, 'step_4')!.config).toMatchObject({ mode: 'remove', tag_id: TAG2 });
    expect(node(draft, 'step_6')!.config).toMatchObject({ target: 'custom_field', key: 'abc', value: '{{vars.x}}' });
    expect(node(draft, 'step_7')!.config).toMatchObject({ target: 'contact_field', key: 'email' });
    expect(node(draft, 'step_8')!.config.actions).toEqual([{ type: 'create_deal', pipeline_id: PIPE, stage_id: STAGE, title: 'Lead', value: 5 }]);
    expect(node(draft, 'step_9')!.config.actions).toEqual([{ type: 'move_deal_stage', pipeline_id: PIPE, stage_id: STAGE, status: 'won' }]);
    expect(node(draft, 'step_10')!.config.actions).toEqual([{ type: 'set_conversation_status', status: 'closed' }]);
    expect(node(draft, 'step_11')!.config.actions).toEqual([{ type: 'notify_team', target: 'admins', note: 'New lead' }]);
    expect(node(draft, 'step_12')!.config.actions).toEqual([{ type: 'start_flow', flow_id: FLOW }]);
    expect(draft.mapped.map((m) => m.to)).toEqual(['keyword', 'send_message', 'send_template', 'set_tag', 'set_tag', 'assign_agent',
      'set_attribute', 'set_attribute', 'actions:create_deal', 'actions:move_deal_stage', 'actions:set_conversation_status',
      'actions:notify_team', 'actions:start_flow', 'smart_delay']);
  });

  it('makes a keyword rule a draft the publish validator accepts', () => {
    const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'] }), [
      step('send_message', { text: 'Hello' }, { position: 0 }),
      step('add_tag', { tag_id: TAG }, { position: 1 }),
    ]);
    expect(errors(draft)).toEqual([]);
  });

  it('joins both branches of a condition at the step after it, as the rules engine does', () => {
    const cond = step('condition', { subject: 'tag_presence', operand: TAG }, { position: 0 });
    const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'] }), [
      cond,
      step('send_message', { text: 'Tagged' }, { parent_step_id: cond.id, branch: 'yes', position: 0 }),
      step('send_message', { text: 'Not tagged' }, { parent_step_id: cond.id, branch: 'no', position: 0 }),
      step('add_tag', { tag_id: TAG2 }, { parent_step_id: cond.id, branch: 'no', position: 1 }),
      step('send_message', { text: 'After' }, { position: 1 }),
    ]);
    expect(draft.issues).toEqual([]);
    const condition = draft.nodes.find((n) => n.node_type === 'condition')!;
    expect(condition.config.rules).toEqual([{ subject: 'tag', subject_key: TAG, operator: 'present' }]);
    const after = draft.nodes.find((n) => n.config.text === 'After')!;
    const yes = node(draft, condition.config.true_next as string)!;
    const no = node(draft, condition.config.false_next as string)!;
    expect(yes.config).toMatchObject({ text: 'Tagged', next_node_key: after.node_key });
    expect(no.config.text).toBe('Not tagged');
    expect(node(draft, no.config.next_node_key as string)!.config).toMatchObject({ mode: 'add', next_node_key: after.node_key });
    expect(after.config.next_node_key).toBe('');
    expect(errors(draft)).toEqual([]);
  });

  it('copies a contact-field and a time-of-day condition, and an empty branch goes straight on', () => {
    const field = step('condition', { subject: 'contact_field', operand: 'company', value: 'Acme' }, { position: 0 });
    const time = step('condition', { subject: 'time_of_day', operand: '09:00-17:30', timezone: 'Asia/Kolkata' }, { position: 1 });
    const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'] }), [field, time]);
    const [first, second] = draft.nodes.filter((n) => n.node_type === 'condition');
    expect(first.config).toMatchObject({ rules: [{ subject: 'contact_field', subject_key: 'company', operator: 'equals', value: 'Acme' }],
      true_next: second.node_key, false_next: second.node_key });
    expect(second.config).toMatchObject({ rules: [{ subject: 'time', operator: 'between', value: '09:00', value2: '17:30' }],
      timezone: 'Asia/Kolkata', true_next: '', false_next: '' });
    expect(draft.issues).toEqual([]);
  });

  it('leaves a condition it cannot copy empty, says why, and the validator keeps the draft from going live', () => {
    for (const [config, code] of [
      [{ subject: 'message_content', value: 'refund' }, 'conditionMessageContent'],
      [{ subject: 'contact_field', operand: 'city', value: 'Pune' }, 'conditionFieldUnknown'],
      [{ subject: 'time_of_day', operand: 'soon' }, 'conditionInvalid'],
      [{ subject: 'bogus' }, 'conditionInvalid'],
    ] as const) {
      const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'] }), [step('condition', config, { position: 0 })]);
      expect(draft.issues.map((i) => i.code)).toEqual([code]);
      const condition = draft.nodes.find((n) => n.node_type === 'condition')!;
      expect(condition.config.rules).toBeUndefined();
      expect(errors(draft).some((e) => e.node_key === condition.node_key)).toBe(true);
    }
  });

  it('copies buttons and lists, routes every tap to the next step and lists what changed', () => {
    const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['menu'] }), [
      step('send_buttons', { kind: 'buttons', body: 'Pick', header: 'Menu', footer: 'Bye', media: { type: 'image', url: 'https://x.test/a.png' },
        buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', action: { type: 'url', url: 'https://x.test' } }] }, { position: 0 }),
      step('send_list', { kind: 'list', body: 'Choose', button_label: 'Open', wait_for_reply: true,
        sections: [{ title: 'S', rows: [{ id: 'r1', title: 'Row', description: 'D' }] }] }, { position: 1 }),
    ]);
    expect(node(draft, 'step_1')!.config).toEqual({ text: 'Pick', header_text: 'Menu', footer_text: 'Bye',
      buttons: [{ reply_id: 'a', title: 'A', next_node_key: 'step_2' }, { reply_id: 'b', title: 'B', next_node_key: 'step_2' }] });
    expect(node(draft, 'step_2')!.config).toEqual({ text: 'Choose', button_label: 'Open',
      sections: [{ title: 'S', rows: [{ reply_id: 'r1', title: 'Row', description: 'D', next_node_key: '' }] }] });
    expect(draft.issues.map((i) => [i.code, i.node_key])).toEqual([
      ['mediaDropped', 'step_1'], ['buttonsWait', 'step_1'], ['buttonActionDropped', 'step_1'],
    ]);
    expect(errors(draft)).toEqual([]);
  });

  it('copies a webhook as an API request without typed secrets, and ends the run on a failed call', () => {
    const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'] }), [
      step('send_webhook', { url: 'https://hooks.example.com/in', method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer live-abc', 'X-Api-Key': '{{workspace.crm_key}}' },
        body_template: '{"text":"{{message.text}}"}', mappings: [{ path: 'data.id', var_key: 'crm_id' }] }, { position: 0 }),
      step('send_webhook', { url: 'https://hooks.example.com/b', method: 'PUT' }, { position: 1 }),
    ]);
    const api = node(draft, 'step_1')!;
    expect(api.node_type).toBe('api_request');
    expect(api.config).toEqual({ method: 'POST', url: 'https://hooks.example.com/in',
      headers: [{ key: 'Content-Type', value: 'application/json' }, { key: 'X-Api-Key', value: '{{workspace.crm_key}}' }],
      body: '{"text":"{{message.text}}"}', mappings: [{ path: 'data.id', var_key: 'crm_id' }],
      routes: [{ status: '2xx', next_node_key: 'step_2' }], fallback_next: '' });
    // The typed secret is nowhere in the draft.
    expect(JSON.stringify(draft)).not.toContain('live-abc');
    expect(draft.issues.map((i) => [i.code, i.detail ?? null])).toEqual([
      ['webhookNoBody', null], ['webhookSecretHeader', 'Authorization'], ['messageTextPlaceholder', null],
    ]);
    expect(draftUsesSecrets(draft.nodes, new Set(['crm_key']))).toBe(true);
    expect(draftUsesSecrets(draft.nodes, new Set(['other']))).toBe(false);
    expect(draftUsesSecrets(draft.nodes, new Set())).toBe(false);
  });

  it('reports a step it has no flow form for, and a notice placeholder', () => {
    const draft = ruleToFlowDraft(rule('keyword_match', { keywords: ['hi'] }), [
      step('teleport', {}, { position: 0 }),
      step('notify_team', { audience: 'assignee', text: 'Lead {{contact.name}}' }, { position: 1 }),
    ]);
    expect(draft.issues.map((i) => [i.code, i.subject])).toEqual([['noticePlaceholder', 'notify_team'], ['stepUnknown', 'teleport']]);
    expect(draft.nodes.map((n) => n.node_type)).toEqual(['start', 'actions']);
  });

  it('copies a tag-removed rule with a wait; the validator refuses the wait in the event flow', () => {
    if (!flowTriggerReady('tag_removed', 'whatsapp')) return;
    const draft = ruleToFlowDraft(rule('tag_removed', { tag_id: TAG }), [
      step('wait', { amount: 1, unit: 'days' }, { position: 0 }),
      step('send_template', { template_name: 'winback' }, { position: 1 }),
    ]);
    expect(draft.trigger_type).toBe('tag_removed');
    expect(errors(draft).map((e) => e.node_key)).toContain('step_1');
  });

  it('never changes the rule it reads', () => {
    const steps = [step('send_message', { text: 'Hi' }, { position: 0 })];
    const source = rule('keyword_match', { keywords: ['hi'] });
    const before = JSON.stringify([source, steps]);
    ruleToFlowDraft(source, steps);
    expect(JSON.stringify([source, steps])).toBe(before);
  });
});
