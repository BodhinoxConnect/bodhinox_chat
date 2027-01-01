import { describe, expect, it } from 'vitest';
import { flowNodesFor, flowTriggersFor, FLOW_TRIGGERS_BY_CHANNEL, MESSENGER_NODE_SUPPORT, nodeAvailableOn, scopeChannels, scopeIncludes, triggerAvailableOn } from '@/lib/channels/capabilities';
import { getT } from '@/lib/i18n/translate';
import { INSTAGRAM_LIMITS } from '@/lib/instagram/graph-limits';
import { MESSENGER_LIMITS, messengerMediaAllowed, messengerQuickRepliesFit } from '@/lib/messenger/limits';
import { mediaObjectUrl } from '@/lib/storage/client';
import { NODE_REGISTRY } from './node-registry';
import { FLOW_ACTION_TYPES, FLOW_TRIGGER_TYPES, type FlowNodeType } from './types';
import { validateFlowForActivation } from './validate';

// v2.3-g, piece B: what a Facebook Messenger flow may have, and what publishing says about the rest.
const t = getT('Flows.messenger');
const tSection = getT('Flows.channelSection');
const START = { node_key: 'start', node_type: 'start' as const, config: { next_node_key: 'hi' } };
const flow = (extra: Record<string, unknown> = {}) => ({ name: 'Hello', trigger_type: 'keyword' as const, trigger_config: { keywords: ['hi'] },
  entry_node_id: 'start', channel_scope: 'messenger' as const, ...extra });
type Args = Parameters<typeof validateFlowForActivation>;
const validate = (step: { node_type: string; config: Record<string, unknown> }, extra: Record<string, unknown> = {}) =>
  validateFlowForActivation(flow(extra) as Args[0], [START, { node_key: 'hi', ...step }] as Args[1], { ticketStep: true });
const errors = (node_type: string, config: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  validate({ node_type, config }, extra).filter((i) => i.severity === 'error').map((i) => i.message);
const HI = { node_type: 'send_message', config: { text: 'Welcome', next_node_key: '' } };
const rows = (n: number, title = 'Row') => ({ sections: [{ rows: Array.from({ length: n }, (_, i) => ({ reply_id: `r${i}`, title: `${title} ${i}` })) }] });

const NO = ['send_template', 'send_form', 'send_product', 'send_product_list', 'send_catalog', 'send_storefront_link', 'payment_link', 'book_appointment',
  'ask_location', 'ask_address', 'conversion_event', 'ig_comment_reply', 'ig_private_reply', 'send_location', 'send_sms'] as const;
const YES = ['start', 'send_message', 'send_buttons', 'send_card', 'send_gallery', 'collect_input', 'ask_media', 'ai_reply', 'condition', 'set_tag',
  'set_attribute', 'api_request', 'connect_flow', 'assign_agent', 'actions', 'randomizer', 'smart_delay', 'google_sheets', 'handoff', 'end'] as const;
const FITS = ['send_media', 'send_list'] as const;

describe('steps on Messenger', () => {
  it('places every step type', () => {
    expect([...NO, ...YES, ...FITS].sort()).toEqual(Object.keys(NODE_REGISTRY).sort());
    expect(Object.keys(MESSENGER_NODE_SUPPORT).sort()).toEqual(Object.keys(NODE_REGISTRY).sort());
    expect(flowNodesFor('messenger').sort()).toEqual([...YES, ...FITS].sort());
  });

  it.each(YES)('%s runs', (node) => expect(nodeAvailableOn(node, 'messenger', { text: 'hi' })).toEqual({ ok: true }));

  it.each(NO)('%s is refused by name when the flow is set live', (node) => {
    expect(nodeAvailableOn(node, 'messenger')).toEqual({ ok: false, reason: 'unavailable_on_channel' });
    expect(errors(node, {})).toContain(tSection('nodeUnavailable', { node, channel: 'Messenger' }));
  });

  it('sends a list only as 1 to 13 quick replies with titles of up to 20 characters', () => {
    const ok = (config: Record<string, unknown>) => nodeAvailableOn('send_list', 'messenger', config).ok;
    expect([ok(rows(0)), ok(rows(1)), ok(rows(13)), ok(rows(14))]).toEqual([false, true, true, false]);
    expect(ok(rows(1, 'x'.repeat(18)))).toBe(true);
    expect(ok(rows(1, 'x'.repeat(19)))).toBe(false);
    expect(errors('send_list', { text: 'Pick', button_label: 'See', ...rows(1, 'x'.repeat(19)) })).toContain(t('issueList', { max: 13, chars: 20 }));
    // The wording with the unknown-step text is for steps Messenger does not have at all.
    // One sentence with Messenger's own limit, not WhatsApp's 24 too.
    expect(errors('send_list', { text: 'Pick', button_label: 'See', ...rows(1, 'x'.repeat(30)) }).join()).not.toContain('24 chars');
    expect(errors('send_list', { text: 'Pick', button_label: 'See', ...rows(14) }).join()).not.toContain('is not available');
  });

  it('publishes a list of 13 and refuses 14, once; Instagram has the same 13; WhatsApp stays at 10', () => {
    const list = (n: number, channel_scope = 'messenger') => errors('send_list', { text: 'Pick', button_label: 'See',
      sections: [{ rows: rows(n).sections[0].rows.map((row) => ({ ...row, next_node_key: 'start' })) }] }, { channel_scope });
    expect(list(13)).toEqual([]);
    expect(list(14)).toEqual([t('issueList', { max: 13, chars: 20 })]);
    const tooMany = getT('Validation.flows')('tooManyRows', { max: 10 });
    expect(list(13, 'instagram')).toEqual([]);
    expect(list(14, 'instagram')).toContain(getT('Validation.flows')('tooManyRows', { max: 13 }));
    for (const scope of ['whatsapp', 'any']) {
      expect(list(10, scope), scope).toEqual([]);
      expect(list(11, scope), scope).toContain(tooMany);
    }
  });

  const ID = '11111111-1111-4111-8111-111111111111';
  const label = getT('Flows.nodes.actions');
  const REFUSED: [string, Record<string, unknown>][] = [
    ...(['instagram', 'whatsapp'] as const).flatMap((channel) => (['opted_in', 'opted_out'] as const).map((state): [string, Record<string, unknown>] =>
      [channel === 'whatsapp' ? label('recordConsent') : label('types.set_channel_consent'), { type: 'set_channel_consent', channel, state }])),
    [label('types.log_conversion'), { type: 'log_conversion', event_type_id: ID }],
    [label('types.subscribe_sequence'), { type: 'subscribe_sequence', sequence_id: ID }],
    [label('types.unsubscribe_sequence'), { type: 'unsubscribe_sequence', sequence_id: ID }],
    [label('types.create_discount_code'), { type: 'create_discount_code', percent: 10, hours: 24, var_key: 'gift' }],
  ];
  const ALLOWED: Record<string, unknown>[] = [
    { type: 'add_tag', tag_id: ID }, { type: 'remove_tag', tag_id: ID }, { type: 'set_field', target: 'contact_field', key: 'name', value: 'x' },
    { type: 'set_workspace_field', key: 'count', mode: 'increment', value: '1' }, { type: 'start_flow', flow_id: ID }, { type: 'stop_flow', flow_id: ID },
    { type: 'pause_automations', minutes: null }, { type: 'resume_automations' }, { type: 'set_conversation_status', status: 'closed' },
    { type: 'notify_team', target: 'admins' }, { type: 'create_deal', pipeline_id: ID, stage_id: ID, title: 'Lead' }, { type: 'move_deal_stage', pipeline_id: ID, stage_id: ID },
    { type: 'create_ticket', subject: 'Repair', priority: 'normal' },
  ];
  it.each([
    ['the Actions step', 'actions.0', (action: unknown) => ({ node_type: 'actions', config: { actions: [action], next_node_key: 'start' } })],
    ['a question\'s actions on a valid answer', 'on_success_actions.0', (action: unknown) => ({ node_type: 'collect_input',
      config: { prompt_text: 'Name?', var_key: 'n', next_node_key: 'start', on_success_actions: [action] } })],
  ] as const)('refuses consent, conversion, sequence and discount code actions by name in %s, and takes the others', (_holder, field, step) => {
    const found = (action: unknown, channel_scope = 'messenger') => validate(step(action), { channel_scope }).filter((i) => i.severity === 'error' && i.node_key === 'hi').map((i) => [i.node_key, i.field, i.message]);
    for (const [name, action] of REFUSED) expect(found(action), JSON.stringify(action)).toEqual([['hi', field, t('issueAction', { action: name })]]);
    for (const action of ALLOWED) expect(found(action), JSON.stringify(action)).toEqual([]);
    // Every action type but the Mailchimp one (its button rule has tests of its own) is in one of the two lists.
    expect(new Set([...REFUSED.map(([, a]) => a.type), ...ALLOWED.map((a) => a.type), 'add_to_email_list'])).toEqual(new Set(FLOW_ACTION_TYPES));
    expect(found({ type: 'log_conversion', event_type_id: ID }, 'instagram')).toEqual([]);
  });

  const own = (name: string) => mediaObjectUrl('flow-media', `account-1/${name}`);

  it('refuses a file from an outside address, in a step and in the message for an unexpected answer: the send takes our own storage only', () => {
    const outside = 'https://x.test/a.png';
    expect(errors('send_media', { media_type: 'image', media_url: outside })).toEqual([t('issueMediaSource')]);
    // No file yet: only the sentence that asks for one.
    expect(errors('send_media', { media_type: 'image', media_url: '' })).toEqual([getT('Validation.flows')('sendMediaNeedsFile')]);
    expect(errors('send_media', { media_type: 'image', media_url: own('a.png'), filename: 'a.png' })).toEqual([]);
    const fallback = (media_url: string, channel_scope = 'messenger') => validate(HI, { channel_scope, fallback_policy: { fallback_message: { text: 'Sorry', media_type: 'image', media_url } } })
      .filter((i) => i.severity === 'error').map((i) => [i.scope, i.field, i.message]);
    const issue = (key: 'issueMediaSource' | 'issueMediaType') => [['flow', 'fallback_policy.fallback_message', t(key)]];
    expect([fallback(outside), fallback(own('a.webp')), fallback(own('a.png')), fallback(outside, 'whatsapp')]).toEqual([issue('issueMediaSource'), issue('issueMediaType'), [], []]);
  });

  it('sends only the file types Messenger takes', () => {
    const ok = (media_type: string, name: string) => nodeAvailableOn('send_media', 'messenger', { media_type, media_url: own(name) }).ok;
    for (const [kind, name] of [['image', 'a.png'], ['image', 'a.JPG'], ['image', 'a.gif'], ['video', 'a.mp4'], ['audio', 'a.mp3'], ['audio', 'a.m4a'],
      ['audio', 'a.wav'], ['document', 'a.pdf'], ['document', 'a.docx'], ['document', 'a.txt']]) expect(ok(kind, name), name).toBe(true);
    for (const [kind, name] of [['image', 'a.webp'], ['image', 'a'], ['video', 'a.webm'], ['audio', 'a.ogg'], ['document', 'a.zip'], ['document', 'a.png'],
      ['sticker', 'a.png'], ['toString', 'a.png']]) expect(ok(kind, name), name).toBe(false);
    expect(errors('send_media', { media_type: 'image', media_url: own('a.webp') })).toContain(t('issueMediaType'));
  });

  it('refuses a text over 1999 characters, whichever text of the step it is', () => {
    const issue = (node_type: string, config: Record<string, unknown>) => validate({ node_type, config })
      .filter((i) => i.message === t('issueTextTooLong', { max: 1999 })).map((i) => [i.severity, i.node_key, i.field]);
    const long = 'x'.repeat(2000), fits = 'x'.repeat(1999);
    expect(issue('send_message', { text: long })).toEqual([['error', 'hi', 'text']]);
    expect(issue('send_message', { text: 'x', alt_texts: ['x', long] })).toEqual([['error', 'hi', 'alt_texts.1']]);
    expect(issue('collect_input', { prompt_text: long, var_key: 'n' })).toEqual([['error', 'hi', 'prompt_text']]);
    expect(issue('collect_input', { prompt_text: 'x', error_text: long, var_key: 'n' })).toEqual([['error', 'hi', 'error_text']]);
    expect(issue('ask_media', { prompt_text: long, var_key: 'n' })).toEqual([['error', 'hi', 'prompt_text']]);
    expect(issue('send_message', { text: fits, alt_texts: [fits] })).toEqual([]);
    expect(nodeAvailableOn('send_message', 'messenger', { text: long })).toEqual({ ok: true, warning: 'text_over_limit' });
  });

  it('keeps the whole text above buttons to 640 characters, link buttons or not', () => {
    const buttons = [{ reply_id: 'a', title: 'A', next_node_key: 'start' }];
    const message = t('issueButtonText', { max: 640 });
    expect(errors('send_buttons', { text: 'x'.repeat(640), buttons })).toEqual([]);
    expect(errors('send_buttons', { text: 'x'.repeat(641), buttons })).toEqual([message]);
    expect(errors('send_buttons', { header_text: 'Hi', text: 'x'.repeat(637), buttons })).toEqual([message]);
    expect(errors('send_buttons', { text: 'Pick', buttons, link_buttons: [{ title: 'Shop', url: 'https://x.test' }] })).toEqual([]);
    expect(errors('send_buttons', { text: 'Pick', buttons, link_buttons: Array.from({ length: 3 }, () => ({ title: 'Shop', url: 'https://x.test' })) })).toHaveLength(1);
  });

  it('refuses a buy button, and Instagram-only facts and goals', () => {
    const buy = { type: 'buy', title: 'Buy', amount_minor: 100, currency: 'INR' };
    expect(errors('send_card', { card: { title: 'Bag', buttons: [buy] } })).toEqual([t('issueBuyButton')]);
    expect(errors('send_gallery', { cards: [{ title: 'Bag' }, { title: 'Hat', buttons: [buy] }] })).toEqual([t('issueBuyButton')]);
    expect(errors('send_gallery', { cards: Array.from({ length: 10 }, () => ({ title: 'Bag' })) })).toEqual([]);
    expect(errors('send_gallery', { cards: Array.from({ length: 11 }, () => ({ title: 'Bag' })) })).toHaveLength(1);
    expect(errors('condition', { subject: 'ig_profile', subject_key: 'is_follower', operator: 'present' })).toContain(getT('Flows.nodes')('igProfile.onlyInstagram'));
    expect(errors('ai_reply', { goals: [{ type: 'grow_followers' }] })).toContain(getT('Flows.aiGoals')('errors.instagramOnly'));
  });

  it('warns about a wait over 24 hours, once, and never blocks it', () => {
    const issues = (amount: number) => validate({ node_type: 'smart_delay', config: { mode: 'duration', amount, unit: 'hours', next_node_key: 'start' } })
      .filter((i) => i.severity === 'warning' && i.field === 'mode').map((i) => i.message);
    expect(issues(25)).toEqual([getT('Flows.nodes.smartDelay')('messengerWarning')]);
    expect(issues(23)).toEqual([]);
  });

  it('passes a plain flow', () => expect(errors(HI.node_type, HI.config)).toEqual([]));
});

describe('triggers on Messenger', () => {
  const ON = ['keyword', 'first_inbound_message', 'message_received', 'button_reply', 'contact_created', 'outside_hours', 'default_reply', 'manual'];
  it('offers exactly eight, and refuses every other one', () => {
    expect([...flowTriggersFor('messenger')].sort()).toEqual([...ON].sort());
    const refused = tSection('triggerUnavailable', { channel: 'Messenger' });
    for (const trigger_type of FLOW_TRIGGER_TYPES) {
      const issues = validate(HI, { trigger_type, trigger_config: {} }).filter((i) => i.scope === 'trigger' && i.field === 'trigger_type').map((i) => i.message);
      expect(issues, trigger_type).toEqual(ON.includes(trigger_type) ? [] : [refused]);
    }
    expect(FLOW_TRIGGERS_BY_CHANNEL.messenger).toHaveLength(8);
  });

  it('takes one trigger only', () => expect(errors(HI.node_type, HI.config, { extra_triggers: [{ trigger_type: 'keyword', config: { keywords: ['x'] } }] }))
    .toContain(getT('Flows.multiTrigger')('onlyInstagram')));
});

describe('the scope', () => {
  it("'any' and an unset scope never reach Messenger, and a Messenger flow runs nowhere else", () => {
    for (const scope of ['any', 'whatsapp', 'instagram', 'webchat', null, undefined] as const) expect(scopeIncludes(scope, 'messenger')).toBe(false);
    for (const channel of ['whatsapp', 'instagram', 'webchat'] as const) expect(scopeIncludes('messenger', channel)).toBe(false);
    expect(scopeChannels('messenger')).toEqual(['messenger']);
    expect(scopeChannels('any')).toEqual(['whatsapp', 'instagram']);
  });

  it('gives the other channels no Messenger issue', () => {
    const long = { node_type: 'send_message', config: { text: 'x'.repeat(2500), next_node_key: '' } };
    for (const channel_scope of ['whatsapp', 'webchat', undefined]) expect(validate(long, { channel_scope }).filter((i) => i.severity === 'error')).toEqual([]);
    expect(triggerAvailableOn('tag_added', 'messenger')).toBe(false);
    expect((Object.keys(NODE_REGISTRY) as FlowNodeType[]).filter((n) => nodeAvailableOn(n, 'whatsapp').ok)).toHaveLength(flowNodesFor('whatsapp').length);
  });
});

describe('limits', () => {
  it('are the same as Instagram where its checks are reused (buttonTemplateFits, genericTemplateFits)', () => {
    expect([MESSENGER_LIMITS.buttonTextChars, MESSENGER_LIMITS.buttons, MESSENGER_LIMITS.buttonTitleChars, MESSENGER_LIMITS.cards, MESSENGER_LIMITS.cardTitleChars,
      MESSENGER_LIMITS.cardSubtitleChars, MESSENGER_LIMITS.quickReplyTitleChars]).toEqual([INSTAGRAM_LIMITS.buttonTemplateTextChars, INSTAGRAM_LIMITS.buttons,
      INSTAGRAM_LIMITS.buttonTitleChars, INSTAGRAM_LIMITS.genericCards, INSTAGRAM_LIMITS.cardTitleChars, INSTAGRAM_LIMITS.cardSubtitleChars, INSTAGRAM_LIMITS.quickReplyTitleChars]);
  });

  it('at the edge: quick replies and 25 MB', () => {
    const reply = (title = 'Yes') => ({ title, payload: 'p' });
    const many = (n: number) => messengerQuickRepliesFit(Array.from({ length: n }, () => reply()));
    expect([many(0), many(13), many(14)]).toEqual([false, true, false]);
    expect([messengerQuickRepliesFit([reply('x'.repeat(20))]), messengerQuickRepliesFit([reply('x'.repeat(21))]), messengerQuickRepliesFit([{ title: 'a', payload: '' }])]).toEqual([true, false, false]);
    const max = 25 * 1024 * 1024;
    expect([messengerMediaAllowed('video', 'video/mp4', max), messengerMediaAllowed('video', 'video/mp4', max + 1), messengerMediaAllowed('video', 'video/mp4', 0)]).toEqual([true, false, false]);
    expect([messengerMediaAllowed('image', 'image/JPEG; x=1', 9), messengerMediaAllowed('image', 'image/webp', 9), messengerMediaAllowed('toString', 'image/png', 9)]).toEqual([true, false, false]);
  });
});
