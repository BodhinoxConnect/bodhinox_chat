// Stage 5 (5B) publish rules: the combinable trigger set, the reply delay and
// intent match, the new steps (actions, randomizer, smart delay, Google
// Sheets), the new condition subjects, "save answer to", AI goals, buy
// buttons, and the mixed comment-and-message flow shape.
import { describe, expect, it, vi } from 'vitest';
import { findCrossFlowLoop, validateFlowForActivation } from './validate';
import { previewAcceptsText, startPreview, choose } from './preview';
import type { BuilderNode } from '@/components/flows/shared';
import { getT } from '@/lib/i18n/translate';
import { getFlowTemplate } from './templates';

const tDelay = getT('Flows.nodes.smartDelay');

const FLOW_ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const UUID = '33333333-3333-4333-8333-333333333333';

const ig = { id: FLOW_ID, name: 'Shop', trigger_type: 'keyword' as const, trigger_config: { keywords: ['price'] }, entry_node_id: 'start',
  channel_scope: 'instagram' as const };
const wa = { ...ig, channel_scope: 'whatsapp' as const };
const n = (node_key: string, node_type: string, config: Record<string, unknown>) => ({ node_key, node_type, config });
const end = n('end', 'end', {});
const via = (step: ReturnType<typeof n>) => [n('start', 'start', { next_node_key: step.node_key }), step, end];
const errors = (issues: ReturnType<typeof validateFlowForActivation>) => issues.filter((i) => i.severity === 'error');
const fields = (issues: ReturnType<typeof validateFlowForActivation>) => errors(issues).map((i) => i.field);

describe('Record consent on WhatsApp (v1.1-i)', () => {
  const t = getT('Validation.flows');
  const step = (channel: string, state = 'opted_in') => via(n('act', 'actions', { actions: [{ type: 'set_channel_consent', channel, state }], next_node_key: 'end' }));
  const messages = (flow: Parameters<typeof validateFlowForActivation>[0], channel: string, consentV2?: boolean, state?: string) =>
    errors(validateFlowForActivation(flow, step(channel, state), { consentV2 })).map((i) => i.message);

  it('is valid only in a WhatsApp flow with the switch on', () => {
    expect(messages(wa, 'whatsapp', true)).toEqual([]);
    expect(messages(wa, 'whatsapp', true, 'opted_out')).toEqual([]);
    for (const off of [false, undefined]) expect(messages(wa, 'whatsapp', off).join()).toContain(t('consentStepUnavailable'));
    expect(messages(ig, 'whatsapp', true).join()).toContain(t('consentStepUnavailable'));
    expect(messages({ ...ig, channel_scope: 'any' as const }, 'whatsapp', true)).not.toEqual([]);
    expect(messages(wa, 'whatsapp', true, 'maybe')).not.toEqual([]);
    expect(messages(ig, 'instagram')).toEqual([]);
  });

  describe('publish warning when it is not the direct target of a button', () => {
    const consent = (state = 'opted_in', channel = 'whatsapp') => ({ type: 'set_channel_consent', channel, state });
    const act = (action = consent()) => n('act', 'actions', { actions: [action], next_node_key: 'end' });
    const start = (next: string) => n('start', 'start', { next_node_key: next });
    const ask = (next: string) => n('ask', 'send_buttons', { text: 'Offers?', buttons: [
      { reply_id: 'yes', title: 'Yes', next_node_key: next }, { reply_id: 'no', title: 'No', next_node_key: 'end' }] });
    const warnings = (nodes: ReturnType<typeof n>[], flow: Parameters<typeof validateFlowForActivation>[0] = wa) =>
      validateFlowForActivation(flow, nodes, { consentV2: true }).filter((i) => i.message === getT('Flows.nodes.actions')('consentNeedsButton'));

    it('is silent right after a button, a list option or a template button', () => {
      const list = n('ask', 'send_list', { text: 'Pick', button_label: 'Open', sections: [{ title: 'S', rows: [{ reply_id: 'yes', title: 'Yes', next_node_key: 'act' }] }] });
      const template = n('ask', 'send_template', { template_name: 'offer', language: 'en', buttons: [{ reply_id: 'yes', title: 'Yes', next_node_key: 'act' }] });
      for (const question of [ask('act'), list, template]) expect(warnings([start('ask'), question, act(), end])).toEqual([]);
    });

    it('warns after a plain step, after a message that follows the button, and when only one of two ways in is a button', () => {
      const expected = [expect.objectContaining({ severity: 'warning', scope: 'node', node_key: 'act', field: 'actions.0' })];
      const say = n('say', 'send_message', { text: 'Thanks', next_node_key: 'act' });
      expect(warnings([start('act'), act(), end])).toEqual(expected);
      expect(warnings([start('ask'), ask('say'), say, act(), end])).toEqual(expected);
      const split = n('split', 'randomizer', { paths: [{ next_node_key: 'ask' }, { next_node_key: 'act' }] });
      expect(warnings([start('split'), split, ask('act'), act(), end])).toEqual(expected);
      // A template without buttons goes on by itself, so it proves nothing.
      expect(warnings([start('tpl'), n('tpl', 'send_template', { template_name: 'offer', language: 'en', next_node_key: 'act' }), act(), end])).toEqual(expected);
    });

    it('always warns for a question’s typed answer', () => {
      const question = n('q', 'collect_input', { text: 'Offers?', var_key: 'offers', next_node_key: 'end', on_success_actions: [consent()] });
      expect(warnings([start('ask'), ask('q'), question, end])).toEqual([expect.objectContaining({ severity: 'warning', node_key: 'q', field: 'on_success_actions.0' })]);
    });

    it('is silent for an opt-out, for Instagram and for the "Ask for consent" starter', () => {
      expect(warnings([start('act'), act(consent('opted_out')), end])).toEqual([]);
      expect(warnings([start('act'), act(consent('opted_in', 'instagram')), end], ig)).toEqual([]);
      // The starter is listed only with its switch on.
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
      const starter = getFlowTemplate('ask_for_consent')!;
      vi.unstubAllEnvs();
      const nodes = starter.nodes.map((node) => n(node.node_key, node.node_type, node.config as unknown as Record<string, unknown>));
      expect(warnings(nodes)).toEqual([]);
      expect(errors(validateFlowForActivation({ ...wa, entry_node_id: starter.entry_node_id }, nodes, { consentV2: true }))).toEqual([]);
    });
  });
});

describe('Add to Mailchimp list (v2.4-g)', () => {
  const ask = (key: string, yesId: string, next: string) => n(key, 'send_buttons', { text: 'Emails too?', buttons: [
    { reply_id: yesId, title: 'Yes', next_node_key: next }, { reply_id: `${key}_no`, title: 'No', next_node_key: 'end' }] });
  const act = (action: Record<string, unknown>) => n('act', 'actions', { actions: [action], next_node_key: 'end' });
  const step = (action: Record<string, unknown>) => [n('start', 'start', { next_node_key: 'ask' }), ask('ask', 'yes_emails', 'act'), act(action), end];
  it('wave 27 review: the consent button must be on exactly one step', () => {
    const tA = getT('Flows.nodes.actions');
    const action = { type: 'add_to_email_list', consent_reply_id: 'btn_1' };
    // Two questions both use btn_1 (reply ids are only unique within a step): a "Yes" on the other one must not count.
    const two = [n('start', 'start', { next_node_key: 'q1' }), ask('q1', 'btn_1', 'q2'), ask('q2', 'btn_1', 'act'), act(action), end];
    const issues = errors(validateFlowForActivation(wa, two));
    expect(issues).toContainEqual(expect.objectContaining({ node_key: 'act', field: 'actions.0', message: tA('emailListButtonNotUnique') }));
    // No step has the id.
    const none = [n('start', 'start', { next_node_key: 'act' }), act(action), end];
    expect(errors(validateFlowForActivation(wa, none))).toContainEqual(expect.objectContaining({ node_key: 'act', field: 'actions.0', message: tA('emailListNeedsButton') }));
    // A list row counts as a step too.
    const list = n('q2', 'send_list', { text: 'Pick', button_label: 'Open', sections: [{ title: 'S', rows: [{ reply_id: 'btn_1', title: 'Yes', next_node_key: 'act' }] }] });
    expect(errors(validateFlowForActivation(wa, [n('start', 'start', { next_node_key: 'q1' }), ask('q1', 'btn_1', 'q2'), list, act(action), end])))
      .toContainEqual(expect.objectContaining({ message: tA('emailListButtonNotUnique') }));
    // A question's actions on a valid answer get the same check.
    const q = n('q', 'collect_input', { text: 'Email?', var_key: 'email', next_node_key: 'end', on_success_actions: [action] });
    expect(errors(validateFlowForActivation(wa, [n('start', 'start', { next_node_key: 'q' }), q, end])))
      .toContainEqual(expect.objectContaining({ node_key: 'q', field: 'on_success_actions.0', message: tA('emailListNeedsButton') }));
  });
  it('left-c: in an Instagram flow the consent button needs plain text', () => {
    const plain = getT('Flows.nodes.actions')('emailListButtonPlainTitle');
    const titled = (title: string) => step({ type: 'add_to_email_list', consent_reply_id: 'yes_emails' }).map((node) => (node.node_key !== 'ask' ? node
      : { ...node, config: { ...node.config, buttons: [{ reply_id: 'yes_emails', title, next_node_key: 'act' }] } }));
    const refused = (flow: typeof ig | typeof wa, title: string) => errors(validateFlowForActivation(flow, titled(title))).some((i) => i.message === plain && i.field === 'actions.0');
    expect(refused(ig, 'Yes {{contact.name}}')).toBe(true);
    expect(refused(ig, 'Yes please')).toBe(false);
    expect(refused(wa, 'Yes {{contact.name}}')).toBe(false);
  });
  it('needs its consent button: one naming it is valid on both channels; none, a blank one or extra keys are refused', () => {
    expect(errors(validateFlowForActivation(wa, step({ type: 'add_to_email_list', consent_reply_id: 'yes_emails' })))).toEqual([]);
    expect(errors(validateFlowForActivation(ig, step({ type: 'add_to_email_list', consent_reply_id: 'yes_emails' })))).toEqual([]);
    for (const bad of [{}, { consent_reply_id: '' }, { consent_reply_id: '  ' }, { consent_reply_id: 7 }, { consent_reply_id: 'y'.repeat(257) }])
      expect(errors(validateFlowForActivation(wa, step({ type: 'add_to_email_list', ...bad })))).not.toEqual([]);
    expect(errors(validateFlowForActivation(wa, step({ type: 'add_to_email_list', consent_reply_id: 'yes_emails', list_id: 'abc' })))).not.toEqual([]);
  });
});

describe('multiple triggers', () => {
  const nodes = via(n('msg', 'send_message', { text: 'Hi', next_node_key: 'end' }));

  it('lets an Instagram flow add up to four combinable triggers', () => {
    const extra = [
      { trigger_type: 'ig_story_reply', config: {} },
      { trigger_type: 'ig_ref', config: { refs: ['spring'] } },
      { trigger_type: 'ad_click', config: {} },
      { trigger_type: 'keyword', config: { keywords: ['cost'] } },
    ];
    expect(errors(validateFlowForActivation({ ...ig, extra_triggers: extra }, nodes))).toEqual([]);
    expect(fields(validateFlowForActivation({ ...ig, extra_triggers: [...extra, extra[0]] }, nodes))).toContain('extra_triggers');
  });

  it('keeps WhatsApp flows, and default reply or manual primaries, to one trigger', () => {
    const extra = [{ trigger_type: 'keyword', config: { keywords: ['cost'] } }];
    expect(fields(validateFlowForActivation({ ...wa, extra_triggers: extra }, nodes))).toContain('extra_triggers');
    for (const trigger_type of ['default_reply', 'manual'] as const) {
      expect(fields(validateFlowForActivation({ ...ig, trigger_type, trigger_config: {}, extra_triggers: extra }, nodes))).toContain('trigger_type');
    }
    expect(fields(validateFlowForActivation({ ...ig, extra_triggers: [{ trigger_type: 'default_reply', config: {} }] }, nodes)))
      .toContain('extra_triggers.0.trigger_type');
  });

  it('checks each extra trigger like a primary one, at its own path', () => {
    const issues = validateFlowForActivation({ ...ig, extra_triggers: [{ trigger_type: 'keyword', config: { keywords: [] } },
      { trigger_type: 'ig_ref', config: { refs: [] } }] }, nodes);
    expect(fields(issues)).toEqual(expect.arrayContaining(['extra_triggers.0.config.keywords', 'extra_triggers.1.config.refs']));
  });

  it('a keyword flow with a comment trigger is a comment flow: the private reply comes first', () => {
    const extra = [{ trigger_type: 'ig_comment', config: { post_scope: 'any' } }];
    expect(errors(validateFlowForActivation({ ...ig, extra_triggers: extra }, nodes)).length).toBeGreaterThan(0);
    const pr = [n('start', 'start', { next_node_key: 'reply' }), n('reply', 'ig_comment_reply', { replies: ['Sent!'], next_node_key: 'pr' }),
      n('pr', 'ig_private_reply', { text: 'Here you go', next_node_key: '' }), end];
    expect(errors(validateFlowForActivation({ ...ig, extra_triggers: extra }, pr))).toEqual([]);
  });
});

describe('trigger settings', () => {
  const nodes = [n('start', 'start', { next_node_key: 'pr' }), n('pr', 'ig_private_reply', { text: 'Hi' }), end];
  const comment = { ...ig, trigger_type: 'ig_comment' as const };

  it('accepts a reply delay of 0 to 600 whole seconds on comment triggers', () => {
    for (const ok of [0, 30, 600]) {
      expect(fields(validateFlowForActivation({ ...comment, trigger_config: { post_scope: 'any', reply_delay_seconds: ok } }, nodes))).toEqual([]);
    }
    for (const bad of [601, -1, 2.5, '30']) {
      expect(fields(validateFlowForActivation({ ...comment, trigger_config: { post_scope: 'any', reply_delay_seconds: bad } }, nodes)))
        .toContain('trigger_config.reply_delay_seconds');
    }
  });

  it('accepts a comment trigger set to the first comment per post or every matching comment, nothing else', () => {
    for (const ok of [undefined, 'first_per_post', 'every_comment']) {
      expect(fields(validateFlowForActivation({ ...comment, trigger_config: { post_scope: 'any', comment_frequency: ok } }, nodes))).toEqual([]);
    }
    for (const bad of ['always', 1, true]) {
      expect(fields(validateFlowForActivation({ ...comment, trigger_config: { post_scope: 'any', comment_frequency: bad } }, nodes)))
        .toContain('trigger_config.comment_frequency');
    }
  });

  it('accepts when the public reply is posted, and needs a reply to keep as a backup (igp-c)', () => {
    const check = (config: Record<string, unknown>) =>
      fields(validateFlowForActivation({ ...comment, trigger_config: { post_scope: 'any', ...config } }, nodes));
    for (const ok of [{}, { public_reply_when: 'always' }, { public_reply_when: 'dm_refused', public_replies: ['Please message us'] }])
      expect(check(ok)).toEqual([]);
    for (const bad of ['never', 1, true, null]) expect(check({ public_reply_when: bad })).toContain('trigger_config.public_reply_when');
    for (const public_replies of [undefined, [], [' ']])
      expect(check({ public_reply_when: 'dm_refused', public_replies })).toEqual(['trigger_config.public_replies']);
  });

  it('needs an intent sentence of at most 300 characters, and warns without AI', () => {
    const msg = via(n('msg', 'send_message', { text: 'Hi', next_node_key: 'end' }));
    const intent = (text: unknown, aiConfigured?: boolean) => validateFlowForActivation({ ...ig, trigger_config: { keywords: [], match_type: 'intent', intent: text } }, msg, { aiConfigured });
    expect(intent('asks about the price')).toEqual([]);
    expect(fields(intent(''))).toEqual(['trigger_config.intent']);
    expect(fields(intent('x'.repeat(301)))).toEqual(['trigger_config.intent']);
    expect(intent('asks about the price', false)).toEqual([expect.objectContaining({ severity: 'warning', field: 'trigger_config.match_type' })]);
  });
});

describe('new steps', () => {
  it('Actions: 1 to 10 well-formed actions, never starting or stopping this flow', () => {
    const step = (actions: unknown, next = 'end') => validateFlowForActivation(ig, via(n('act', 'actions', { actions, next_node_key: next })));
    expect(errors(step([{ type: 'add_tag', tag_id: UUID }, { type: 'set_workspace_field', key: 'orders', mode: 'increment', value: '1' },
      { type: 'pause_automations', minutes: null }, { type: 'start_flow', flow_id: OTHER }, { type: 'notify_team', target: 'admins', note: 'Lead!' },
      { type: 'set_field', target: 'contact_field', key: 'phone', value: '{{vars.phone}}' }]))).toEqual([]);
    // The last step may be an Actions step.
    expect(errors(validateFlowForActivation(ig, [n('start', 'start', { next_node_key: 'act' }), n('act', 'actions', { actions: [{ type: 'resume_automations' }] })]))).toEqual([]);
    expect(fields(step([]))).toEqual(['actions']);
    expect(fields(step(Array.from({ length: 11 }, () => ({ type: 'resume_automations' }))))).toEqual(['actions']);
    expect(fields(step([{ type: 'start_flow', flow_id: FLOW_ID }, { type: 'stop_flow', flow_id: FLOW_ID }]))).toEqual(['actions.0', 'actions.1']);
    expect(fields(step([{ type: 'set_workspace_field', key: 'orders', mode: 'increment', value: '{{vars.n}}' },
      { type: 'pause_automations', minutes: 45 }, { type: 'set_field', target: 'contact_field', key: 'opted_out_at', value: 'x' }, { type: 'drop_table' }])))
      .toEqual(['actions.0', 'actions.1', 'actions.2', 'actions.3']);
  });

  it('Randomizer: 2 to 6 paths whose shares total 100, each with a next step', () => {
    const split = (paths: unknown) => validateFlowForActivation(ig, [...via(n('r', 'randomizer', { sticky: false, paths })), n('b', 'end', {})]);
    expect(errors(split([{ id: 'A', weight: 50, next_node_key: 'end' }, { id: 'B', weight: 50, next_node_key: 'b' }]))).toEqual([]);
    expect(fields(split([{ id: 'A', weight: 60, next_node_key: 'end' }, { id: 'B', weight: 30, next_node_key: 'b' }]))).toEqual(['paths']);
    expect(fields(split([{ id: 'A', weight: 100, next_node_key: 'end' }]))).toEqual(['paths']);
    expect(fields(split([{ id: 'A', weight: 50, next_node_key: 'end' }, { id: 'B', weight: 50, next_node_key: '' }]))).toEqual([]);
    expect(fields(split([{ id: 'A', weight: 50, next_node_key: 'end' }, { id: 'B', weight: 50, next_node_key: 'gone' }]))).toEqual(['paths.1.next_node_key']);
  });

  it('A06: a Randomizer takes 12 paths, and only 6 where the switch is off; the time zone tick is a yes or no', () => {
    const split = (count: number, stepOptions?: boolean) => validateFlowForActivation(ig, via(n('r', 'randomizer', {
      paths: [...'ABCDEFGHIJKLM'].slice(0, count).map((id, i) => ({ id, weight: i ? 7 : 100 - 7 * (count - 1), next_node_key: 'end' })) })), { stepOptions });
    for (const on of [true, undefined]) expect([7, 12, 13].map((count) => fields(split(count, on)))).toEqual([[], [], ['paths']]);
    expect([6, 7].map((count) => fields(split(count, false)))).toEqual([[], ['paths']]);
    expect(split(7, false)[0].message).toContain('6');
    const tick = (type: string, config: Record<string, unknown>) => fields(validateFlowForActivation(wa, via(n('d', type, { next_node_key: 'end', true_next: 'end', false_next: 'end', ...config }))));
    for (const [type, config] of [['smart_delay', { mode: 'duration', amount: 1, unit: 'hours' }], ['condition', { rules: [{ subject: 'time', subject_key: '', operator: 'gt', value: '09:00' }] }]] as const) {
      expect(tick(type, { ...config, contact_timezone: true })).toEqual([]);
      expect(tick(type, { ...config, contact_timezone: 'yes' })).toEqual(['contact_timezone']);
    }
  });

  it('Smart delay: a valid wait and next step; on Instagram and WhatsApp a long wait is a warning, not a block', () => {
    const delay = (config: Record<string, unknown>, flow: typeof ig | typeof wa = ig) => validateFlowForActivation(flow, via(n('d', 'smart_delay', { next_node_key: 'end', ...config })));
    expect(delay({ mode: 'duration', amount: 2, unit: 'hours' })).toEqual([]);
    const long = delay({ mode: 'duration', amount: 2, unit: 'days' });
    expect(errors(long)).toEqual([]);
    expect(long).toEqual([expect.objectContaining({ severity: 'warning', node_key: 'd' })]);
    expect(long[0].message).toBe(tDelay('instagramWarning'));
    // WhatsApp (row 6): a wait past 24 hours warns that only a template gets through; it still publishes.
    const waLong = delay({ mode: 'duration', amount: 2, unit: 'days' }, wa);
    expect(waLong).toEqual([expect.objectContaining({ severity: 'warning', node_key: 'd', field: 'mode', message: tDelay('whatsappWarning') })]);
    expect(delay({ mode: 'until_date', date: '2030-01-01T10:00:00Z' }, wa)).toEqual([expect.objectContaining({ severity: 'warning', message: tDelay('whatsappWarning') })]);
    expect(delay({ mode: 'duration', amount: 2, unit: 'hours' }, wa)).toEqual([]);
    expect(delay({ mode: 'duration', amount: 23, unit: 'hours' }, wa)).toEqual([]);
    expect(delay({ mode: 'duration', amount: 25, unit: 'hours' }, wa)).toEqual([expect.objectContaining({ severity: 'warning' })]);
    expect(fields(delay({ mode: 'duration', amount: 400, unit: 'days' }, wa))).toEqual(['amount']);
    expect(fields(delay({ mode: 'until_date', date: 'soon' }, wa))).toEqual(['date']);
    expect(fields(delay({ mode: 'duration', amount: 1, unit: 'hours', send_window: { from: '25:00', to: '10:00', weekdays: [] } }, wa))).toEqual(['send_window']);
    expect(fields(delay({ mode: 'duration', amount: 1, unit: 'hours', timezone: 'Mars/Base' }, wa))).toEqual(['timezone']);
    expect(fields(validateFlowForActivation(wa, via(n('d', 'smart_delay', { mode: 'duration', amount: 1, unit: 'hours' }))))).toEqual([]);
  });

  it('Google Sheets: an operation, a sheet, columns and a next step', () => {
    const sheets = (config: Record<string, unknown>) => validateFlowForActivation(ig, via(n('g', 'google_sheets', { next_node_key: 'end', failure_next: 'end', ...config })));
    expect(errors(sheets({ op: 'insert_row', spreadsheet_id: 'abc_123', sheet: 'Leads', columns: [{ column: 'Email', value: '{{contact.email}}' }] }))).toEqual([]);
    expect(errors(sheets({ op: 'get_row', spreadsheet_id: 'abc', sheet: 'Leads', columns: [], match: { column: 'Email', value: 'x' },
      var_map: [{ column: 'Plan', var_key: 'plan' }] }))).toEqual([]);
    expect(fields(sheets({ op: 'update_row', spreadsheet_id: 'a/b', sheet: '', columns: [] }))).toEqual(['spreadsheet_id', 'sheet', 'columns', 'match']);
  });

  it('every Stage 5 logic step counts toward the automatic-loop check', () => {
    const loop = [n('start', 'start', { next_node_key: 'a' }), n('a', 'actions', { actions: [{ type: 'resume_automations' }], next_node_key: 'd' }),
      n('d', 'smart_delay', { mode: 'duration', amount: 1, unit: 'minutes', next_node_key: 'a' })];
    expect(errors(validateFlowForActivation(wa, loop)).some((i) => i.node_key === 'a' || i.node_key === 'd')).toBe(true);
  });

  it('a start_flow ring through other live flows is a cross-flow loop', () => {
    const me = { id: FLOW_ID, name: 'Me', entry_node_id: 'start', nodes: [n('start', 'start', { next_node_key: 'a' }),
      n('a', 'actions', { actions: [{ type: 'start_flow', flow_id: OTHER }] })] };
    const other = { id: OTHER, name: 'Other', entry_node_id: 'start', nodes: [n('start', 'start', { next_node_key: 'a' }),
      n('a', 'actions', { actions: [{ type: 'start_flow', flow_id: FLOW_ID }] })] };
    expect(findCrossFlowLoop(me, [other])).toEqual(['Me', 'Other', 'Me']);
  });
});

describe('conditions, save to, goals and buy buttons', () => {
  const cond = (rule: Record<string, unknown>) => validateFlowForActivation(ig, [n('start', 'start', { next_node_key: 'c' }),
    n('c', 'condition', { match: 'all', rules: [rule], true_next: 'end', false_next: 'end' }), end]);

  it('checks each Stage 5 subject key and allows only yes/no operators on yes/no subjects', () => {
    expect(errors(cond({ subject: 'system', subject_key: 'subscribed', operator: 'equals', value: 'true' }))).toEqual([]);
    expect(errors(cond({ subject: 'segment', subject_key: UUID, operator: 'equals', value: 'true' }))).toEqual([]);
    expect(errors(cond({ subject: 'link_click', subject_key: 'c', operator: 'not_equals', value: 'true' }))).toEqual([]);
    expect(errors(cond({ subject: 'workspace_field', subject_key: 'promo_code', operator: 'present' }))).toEqual([]);
    expect(fields(cond({ subject: 'system', subject_key: 'password_hash', operator: 'present' }))).toEqual(['rules.0.subject_key']);
    expect(fields(cond({ subject: 'segment', subject_key: 'x', operator: 'equals', value: 'true' }))).toEqual(['rules.0.subject_key']);
    expect(fields(cond({ subject: 'link_click', subject_key: 'elsewhere', operator: 'equals', value: 'true' }))).toEqual(['rules.0.subject_key']);
    expect(fields(cond({ subject: 'segment', subject_key: UUID, operator: 'gt', value: '1' }))).toEqual(['rules.0.operator']);
  });

  it('checks where an answer is saved, and the actions on a valid answer', () => {
    const ask = (config: Record<string, unknown>) => validateFlowForActivation(ig, via(n('q', 'collect_input', {
      prompt_text: 'Email?', var_key: 'email', validation: 'email', next_node_key: 'end', ...config })));
    expect(errors(ask({ save_to: { target: 'contact_field', key: 'email' }, on_success_actions: [{ type: 'add_tag', tag_id: UUID }] }))).toEqual([]);
    expect(errors(ask({ save_to: { target: 'custom_field', key: UUID } }))).toEqual([]);
    expect(fields(ask({ save_to: { target: 'contact_field', key: 'blocked_at' } }))).toEqual(['save_to']);
    expect(fields(ask({ on_success_actions: [{ type: 'start_flow', flow_id: FLOW_ID }] }))).toEqual(['on_success_actions.0']);
  });

  it('AI goals: up to three valid goals and a finish step', () => {
    const ai = (config: Record<string, unknown>) => fields(validateFlowForActivation(ig, [n('start', 'start', { next_node_key: 'ai' }),
      n('ai', 'ai_reply', { next_node_key: 'end', handoff_next: 'end', ...config }), end]));
    expect(ai({ goals: [{ type: 'share_link', url: 'https://shop.example/x' }, { type: 'capture_lead', fields: ['email', `custom:${UUID}`], on_refusal: 'continue' }],
      finish_next: 'end' })).not.toEqual(expect.arrayContaining(['goals', 'finish_next']));
    // No finish step: the run ends when the goals are done.
    expect(ai({ goals: [{ type: 'grow_followers' }] })).not.toContain('finish_next');
    expect(ai({ goals: [{ type: 'grow_followers' }], finish_next: 'gone' })).toContain('finish_next');
    expect(ai({ goals: Array.from({ length: 4 }, () => ({ type: 'grow_followers' })), finish_next: 'end' })).toContain('goals');
    expect(ai({ goals: [{ type: 'capture_lead', fields: ['password'], on_refusal: 'maybe' }], finish_next: 'end' }))
      .toEqual(expect.arrayContaining(['goals.0.fields', 'goals.0.on_refusal']));
  });

  it('row 8: tasks that save to fields need the finish step, like a lead goal', () => {
    const ai = (config: Record<string, unknown>) => fields(validateFlowForActivation(wa, [n('start', 'start', { next_node_key: 'ai' }),
      n('ai', 'ai_reply', { next_node_key: 'end', handoff_next: 'end', ...config }), end]));
    const tasks = [{ text: 'Ask for their email', save_to: { target: 'contact_field', key: 'email' } }];
    expect(ai({ tasks })).not.toContain('finish_next');
    expect(ai({ tasks, finish_next: 'gone' })).toContain('finish_next');
    expect(ai({ tasks, finish_next: 'end' })).not.toContain('finish_next');
    // Tasks that save nothing keep the plain AI step (no finish port).
    expect(ai({ tasks: [{ text: 'Be kind' }] })).not.toContain('finish_next');
  });

  it('row 8: grow followers is refused on WhatsApp, a warning on both channels, fine on Instagram', () => {
    const steps = [n('start', 'start', { next_node_key: 'ai' }),
      n('ai', 'ai_reply', { next_node_key: 'end', handoff_next: 'end', finish_next: 'end', goals: [{ type: 'grow_followers' }] }), end];
    const goalIssues = (scope: 'whatsapp' | 'instagram' | 'any') =>
      validateFlowForActivation({ ...ig, channel_scope: scope }, steps).filter((i) => i.node_key === 'ai' && i.field === 'goals');
    expect(goalIssues('whatsapp').map((i) => i.severity)).toEqual(['error']);
    expect(goalIssues('any').map((i) => i.severity)).toEqual(['warning']);
    expect(goalIssues('instagram')).toEqual([]);
  });

  it('a buy button needs a valid amount and currency, and payments on publish', () => {
    const card = (button: Record<string, unknown>, payments?: boolean) => validateFlowForActivation(ig,
      via(n('card', 'send_card', { card: { title: 'Mug', buttons: [{ title: 'Buy', ...button }] }, next_node_key: 'end' })),
      payments === undefined ? {} : { caps: { payments } });
    expect(errors(card({ type: 'buy', amount_minor: 49900, currency: 'INR' }))).toEqual([]);
    expect(errors(card({ type: 'buy', amount_minor: 49900, currency: 'INR' }, true))).toEqual([]);
    expect(fields(card({ type: 'buy', amount_minor: 49900, currency: 'INR' }, false))).toEqual(['card.buttons']);
    expect(fields(card({ type: 'buy', amount_minor: 0, currency: 'inr' }))).toEqual(['card.buttons.0']);
  });
});

describe('preview of the new steps', () => {
  const nodes: BuilderNode[] = [
    { node_key: 'start', node_type: 'start', config: { next_node_key: 'act' } },
    { node_key: 'act', node_type: 'actions', config: { actions: [{ type: 'resume_automations' }], next_node_key: 'wait' } },
    { node_key: 'wait', node_type: 'smart_delay', config: { mode: 'duration', amount: 1, unit: 'hours', next_node_key: 'split' } },
    { node_key: 'split', node_type: 'randomizer', config: { paths: [{ id: 'A', weight: 50, next_node_key: 'sheet' }, { id: 'B', weight: 50, next_node_key: 'b' }] } },
    { node_key: 'sheet', node_type: 'google_sheets', config: { next_node_key: 'b', failure_next: 'end' } },
    { node_key: 'b', node_type: 'send_message', config: { text: 'Hi', next_node_key: 'end' } },
    { node_key: 'end', node_type: 'end', config: {} },
  ];

  it('walks actions and a smart delay, lets the author pick a randomizer path and a Sheets outcome', () => {
    let state = startPreview(nodes, 'start');
    expect(state.messages.map((m) => m.note)).toEqual(['actions', 'smart_delay', 'randomizer']);
    expect(state.waiting?.options.map((o) => o.id)).toEqual(['path:A', 'path:B']);
    state = choose(state, 'path:A');
    expect(state.waiting?.options.map((o) => o.id)).toEqual(['next', 'failed']);
    state = choose(state, 'next');
    expect(state.messages.filter((m) => m.from === 'bot').map((m) => m.text)).toEqual(['Hi']);
    expect(state.ended).toBe(true);
    expect(previewAcceptsText(nodes[0], 'x')).toBe(false);
  });
});
