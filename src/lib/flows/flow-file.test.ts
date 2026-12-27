// A06 (127): what is in a flow file and what is taken from one, for every step and trigger type. The routes and the database are in
// flow-file.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultConfigFor } from '@/components/flows/flow-editor-state';
import { buildFlowFile, checkJson, FlowFileError, flowFileText, isFileStep, isFileTrigger, readFlowFile, type FileFlowSource, type LoadedFlow } from './flow-file';
import { FILE_ACTION_TYPES, REF_KINDS, STEP_FIELDS, TRIGGER_FIELDS, type RefKind } from './flow-file-refs';
import { IMPLEMENTED_NODE_TYPES } from './node-registry';
import { flowTemplateChannels, listFlowTemplates } from './templates';
import { openToFill, withToFill } from './to-fill';
import { FLOW_ACTION_TYPES, FLOW_TRIGGER_TYPES, type FlowNodeConfig, type FlowNodeType, type FlowTriggerConfig, type FlowTriggerType, type NodeTiming } from './types';
import { validateFlowForActivation } from './validate';

/** The thing of a kind in the workspace that saves (`a`) and in the one that loads (`b`). */
const id = (kind: RefKind, side: 'a' | 'b' = 'a') => (kind === 'template' || kind === 'workspace_field' ? `my_${kind}` : kind === 'product' ? `SKU-${side}`
  : `${side.repeat(8)}-0000-4000-8000-${String(REF_KINDS.indexOf(kind)).padStart(12, '0')}`);
const nameOf = (kind: RefKind, value: string) => (value === id(kind) ? (kind === 'template' || kind === 'workspace_field' ? value : `My ${kind} | {é}`) : undefined);
const find = (kind: RefKind, name: string, parent?: string) => (name === nameOf(kind, id(kind)) && (parent === undefined || parent === id('pipeline', 'b')) ? { id: id(kind, 'b') } : { reason: 'no_match' as const });
const inB = <T,>(config: T): T => JSON.parse(REF_KINDS.reduce((text, kind) => text.replaceAll(id(kind), id(kind, 'b')), JSON.stringify(config)));
const SECRET = '9f8e7d6c-1111-4222-8333-444455556666';
const MEMBER = '7a7a7a7a-1111-4222-8333-444455556666';

type StepConfig<T extends FlowNodeType> = Required<Extract<FlowNodeConfig, { node_type: T }>['config']>;
type TriggerConfig<T extends FlowTriggerType> = Required<Extract<FlowTriggerConfig, { trigger_type: T }>['config']>;
const next = { next_node_key: 'other' }, failed = { failure_next: 'other' }, ask = { max_attempts: 3, error_text: 'Again', exhausted_next: 'other' };
const custom = `Hi {{contact.name}} {{custom.${id('field')}|there}} {{vars.x}}`;
const saveTo = { target: 'custom_field' as const, key: id('field') };
const cond = { subject: 'tag' as const, subject_key: id('tag'), operator: 'present' as const, value: 'a', value2: 'b' };
const smsValues = { name: { type: 'static' as const, value: custom }, link: { type: 'stop_link' as const } };
const card = { title: 'T', subtitle: 'S', image_url: 'https://shop.example/a.png', default_url: 'https://shop.example/{{vars.x}}', buttons: [
  { type: 'web_url' as const, title: 'Open', url: 'https://shop.example/?utm_source=ig' }, { type: 'postback' as const, title: 'Go', reply_id: 'go', next_node_key: 'other' },
  { type: 'buy' as const, title: 'Buy', amount_minor: 9900, currency: 'INR' }] };

/** Every step with every field. `Required` makes a new field a type error here too. */
const STEPS: { [T in FlowNodeType]: StepConfig<T> } = {
  start: next,
  send_message: { text: custom, alt_texts: ['One', 'Two'], ...next, ...failed },
  send_buttons: { text: custom, header_text: 'H', footer_text: 'F', buttons: [{ reply_id: 'yes', title: 'Yes', ...next }], link_buttons: [{ title: 'Web', url: 'https://shop.example' }], track_clicks: true, ...failed },
  send_list: { text: 'T', button_label: 'B', header_text: 'H', footer_text: 'F', sections: [{ title: 'S', rows: [{ reply_id: 'r1', title: 'R', description: 'D', ...next }] }], ...failed },
  send_media: { media_type: 'image', media_url: 'https://shop.example/a.png', caption: 'C', filename: 'a.png', ...next, ...failed },
  send_location: { latitude: '12.9', longitude: 77.6, name: 'Shop', address: 'Street', ...next, ...failed },
  // `template` is a copy of the workspace's own and never in the file.
  send_sms: { sms_template_id: id('sms_template'), template: undefined as never, values: smsValues, ...next, ...failed },
  collect_input: { prompt_text: 'Q', var_key: 'a', validation: 'number', regex: '^a$', min: 1, max: 9, skip_label: 'Skip', skip_next: 'other', expire_after_hours: 4, ...next, save_to: saveTo, skip_if_known: true,
    on_success_actions: [{ type: 'add_tag', tag_id: id('tag') }], date_quick: ['today', 'tomorrow'], date_calendar: true, date_window: 'future', date_max_days: 30, date_skip_closed: true, ...ask, ...failed },
  condition: { ...cond, match: 'any', rules: [cond, { subject: 'custom_field', subject_key: id('field'), operator: 'equals', value: 'x' }, { subject: 'segment', subject_key: id('segment'), operator: 'equals', value: 'true' },
    { subject: 'sequence', subject_key: id('sequence'), operator: 'equals', value: 'true' }, { subject: 'link_click', subject_key: 'other', operator: 'equals', value: 'true' },
    { subject: 'workspace_field', subject_key: id('workspace_field'), operator: 'equals', value: '1' }, { subject: 'system', subject_key: 'returning', operator: 'equals', value: 'true' }],
    timezone: 'Asia/Kolkata', contact_timezone: true, true_next: 'other', false_next: 'other' },
  set_tag: { mode: 'add', tag_id: id('tag'), ...next },
  set_attribute: { target: 'custom_field', key: id('field'), value: 'V', ...next },
  ask_media: { prompt_text: 'Q', media_types: ['image'], var_key: 'm', skip_label: 'Skip', skip_next: 'other', ...next, ...ask, ...failed },
  ask_location: { prompt_text: 'Q', var_key: 'l', ...next, ...ask, ...failed },
  ask_address: { prompt_text: 'Q', var_key: 'a', ...next, ...ask, ...failed },
  send_form: { form_id: id('form'), cta: 'Open', body: 'B', header: 'H', footer: 'F', var_key: 'f', ...next, ...failed },
  send_product: { product_retailer_id: id('product'), body_text: 'B', footer_text: 'F', ...next, ...failed },
  send_product_list: { header_text: 'H', body_text: 'B', footer_text: 'F', sections: [{ title: 'S', product_retailer_ids: [id('product')] }], ...next, ...failed },
  send_catalog: { body_text: 'B', footer_text: 'F', thumbnail_product_retailer_id: id('product'), ...next, ...failed },
  payment_link: { amount: '499', currency: 'INR', description: 'D', message: 'M', expire_minutes: 60, link_order: true, method: 'pay_in_chat', paid_next: 'other', expired_next: 'other', failed_next: 'other' },
  book_appointment: { service_ids: [id('service')], service_mode: 'online', location_id: id('location'), staff_mode: 'choose', days_ahead: 7, success_next: 'other', unavailable_next: 'other', cancelled_next: 'other' },
  ai_reply: { instructions: 'I', use_knowledge: true, max_turns: 3, var_key: 'v', confidence_threshold: 0.5, ...next, handoff_next: 'other', finish_next: 'other', goal_text: 'G', context: 'C', tasks: [{ text: 'T', save_to: saveTo }],
    goals: [{ type: 'share_link', url: 'https://shop.example', label: 'L' }, { type: 'grow_followers' }, { type: 'capture_lead', fields: ['name', `custom:${id('field')}`], on_refusal: 'handoff' }] },
  conversion_event: { event_name: 'Purchase', value_var: 'v', currency: 'INR', ...next },
  send_storefront_link: { message: 'M', ttl_hours: 24, purpose: 'shop', ...next, failed_next: 'other' },
  send_template: { template_name: id('template'), language: 'en', body_params: [custom], buttons: [{ index: 0, reply_id: 'tpl_1', title: 'Yes', ...next }], ...next, location: { latitude: 1, longitude: '2', name: 'N', address: 'A' },
    offer_expires_in_minutes: 60, coupon_code: 'SAVE', card_params: [['a'], ['b']], fallback_rule: { steps: [{ channel: 'sms', template_id: id('sms_template'), values: smsValues }], on_marketing_limit: true }, ...failed },
  api_request: { method: 'POST', url: 'https://api.example/v1/orders/{{vars.order}}', params: [{ key: 'page', value: '' }], headers: [{ key: 'Authorization', value: '' }], body: '', mappings: [{ path: 'data.items.0.id', var_key: 'o' }],
    routes: [{ status: '2xx', ...next }], fallback_next: 'other' },
  connect_flow: { flow_id: id('flow') },
  assign_agent: { mode: 'specific', agent_id: undefined as never, ...next },
  ig_comment_reply: { replies: ['A', 'B'], ...next },
  ig_private_reply: { text: 'T', alt_texts: ['U'], opt_in_label: 'O', ...next },
  send_card: { card, ...next, track_clicks: true, ...failed },
  send_gallery: { cards: [card, card], ...next, track_clicks: true, ...failed },
  actions: { ...next, actions: [
    { type: 'add_tag', tag_id: id('tag') }, { type: 'remove_tag', tag_id: id('tag') }, { type: 'set_field', target: 'custom_field', key: id('field'), value: custom }, { type: 'set_workspace_field', key: id('workspace_field'), mode: 'increment', value: '1' },
    { type: 'set_channel_consent', channel: 'instagram', state: 'opted_in' }, { type: 'subscribe_sequence', sequence_id: id('sequence') }, { type: 'unsubscribe_sequence', sequence_id: id('sequence') }, { type: 'start_flow', flow_id: id('flow') },
    { type: 'stop_flow', flow_id: id('flow') }, { type: 'pause_automations', minutes: null }, { type: 'resume_automations' }, { type: 'log_conversion', event_type_id: id('conversion') }, { type: 'set_conversation_status', status: 'closed' },
    { type: 'notify_team', target: 'admins', note: 'N' }, { type: 'create_deal', pipeline_id: id('pipeline'), stage_id: id('stage'), title: 'T', value: 5 }, { type: 'move_deal_stage', pipeline_id: id('pipeline'), stage_id: id('stage'), status: 'won' },
    { type: 'add_to_email_list', consent_reply_id: 'yes' }] },
  randomizer: { sticky: true, paths: Array.from({ length: 12 }, (_, i) => ({ id: String.fromCharCode(65 + i), weight: i ? 8 : 12, ...next })) },
  smart_delay: { mode: 'duration', amount: 2, unit: 'hours', amount_field_id: id('field'), date: '2027-01-01T09:00', date_field_id: id('field'), offset_minutes: -5, send_window: { from: '09:00', to: '18:00', weekdays: [1, 2] },
    timezone: 'Asia/Dubai', contact_timezone: true, ...next },
  google_sheets: { op: 'get_row', spreadsheet_id: '', sheet: 'Tab', match: { column: 'A', value: 'v' }, columns: [{ column: 'B', value: 'w' }], var_map: [{ column: 'C', var_key: 'c' }], ...next, ...failed },
  handoff: { note: 'N', assign_to: undefined as never },
  end: {},
};
const services = { service_ids: [id('service')] }, ig = { instagram_account_id: undefined as never };
const TRIGGERS: { [T in FlowTriggerType]: TriggerConfig<T> } = {
  keyword: { keywords: ['hi'], match_type: 'word', intent: 'I', case_sensitive: true, pattern: '^a', icebreaker: true },
  first_inbound_message: { webchat_when: 'any' }, manual: {}, template_reply: { template_name: id('template'), buttons: ['Yes'] }, order_received: {}, ad_click: { ad_ids: undefined as never }, default_reply: { ...ig, frequency: 'every_time' },
  ig_comment: { ...ig, post_scope: 'ad', media_ids: undefined as never, next_after: undefined as never, resolved_media_id: undefined as never, any_ad: true, caption_code: undefined as never, code_after: undefined as never, include_keywords: ['a'], include_mode: 'exact',
    exclude_keywords: ['b'], exclude_mode: 'contains', public_replies: ['P'], public_reply_when: 'always', reply_delay_seconds: 5, comment_frequency: 'every_comment' },
  ig_story_reply: { ...ig, story_ids: undefined as never, keywords: ['a'], match_mode: 'exact', reactions: true }, ig_story_mention: { ...ig, frequency: 'every_time' }, ig_live_comment: { ...ig, keywords: ['a'], match_mode: 'exact', reply_delay_seconds: 5 },
  ig_ref: { ...ig, refs: ['summer'] }, ig_share_to_story: { ...ig, frequency: 'every_time' }, ig_shared_post: { ...ig, media_ids: undefined as never, frequency: 'every_time', reply_delay_seconds: 5 },
  contact_created: {}, tag_added: { tag_id: id('tag') }, outside_hours: { frequency: 'once_per_24h' }, order_created: { source: 'shopify' }, order_paid: { source: 's' }, order_shipped: { source: 's' }, order_delivered: { source: 's' }, order_returned: {},
  payment_received: {}, form_submitted: { form_id: id('form') }, deal_stage_changed: { pipeline_id: id('pipeline'), to_stage_id: id('stage') }, cart_abandoned: {}, appointment_booked: services, appointment_cancelled: services, appointment_rescheduled: services,
  appointment_completed: services, appointment_no_show: services, tag_removed: { tag_id: id('tag') }, field_changed: { field: `custom:${id('field')}` }, conversation_assigned: { agent_id: undefined as never }, contact_date: { field_id: id('field'), yearly: true, hour: 9 },
  message_received: {}, button_reply: { reply_ids: ['yes'] },
  schedule: { schedule: '0 9 * * *', timezone: 'Asia/Kolkata', once_per_contact: true, audience: { type: 'tags', tagIds: [id('tag')], excludeTagIds: [id('tag')] } },
};

const flow = (over: Partial<FileFlowSource> = {}): FileFlowSource => ({ name: 'Welcome', description: 'D', channel_scope: 'whatsapp', trigger_type: 'keyword', trigger_config: { keywords: ['hi'] }, extra_triggers: [], entry_node_id: 'start',
  fallback_policy: {}, canvas_notes: [], whatsapp_config_id: null, nodes: [node('start', 'start', { next_node_key: 'other' }), node('other', 'end', {})], ...over });
const node = (node_key: string, node_type: string, config: unknown) => ({ node_key, node_type, config, position_x: 10, position_y: -20 });
const step = (type: string, config: unknown) => flow({ nodes: [node('it', type, config), node('other', 'end', {})] });
const save = (source: FileFlowSource) => JSON.parse(JSON.stringify(buildFlowFile([source], nameOf)));
const load = (file: unknown): LoadedFlow => { checkJson(file); return JSON.parse(JSON.stringify(readFlowFile(file, find)[0])); };
const through = (type: string, config: unknown) => { const file = save(step(type, config)); return { text: JSON.stringify(file), saved: file.flows[0].steps[0].settings, ...load(file), config: load(file).nodes[0]?.config }; };
const clean = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const codeOf = (run: () => unknown) => { try { run(); } catch (e) { if (e instanceof FlowFileError) return e.code; throw e; } return 'fine'; };

beforeEach(() => {
  for (const name of ['FLOW_EXTRA_STEPS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SMS_ENABLED', 'SEND_FALLBACK_ENABLED', 'GOOGLE_SHEETS_ENABLED', 'AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'INSTAGRAM_ENABLED', 'IG_SHARE_TRIGGER_ENABLED', 'INSTAGRAM_SHARE_TO_STORY_ENABLED'])
    vi.stubEnv(name, 'true');
  for (const [name, value] of Object.entries({ APP_URL: 'https://app.example.test', CHAT_LINK_BASE_URL: 'https://go.example', S3_ENDPOINT: 'https://store.example', INSTAGRAM_APP_ID: '1', INSTAGRAM_APP_SECRET: 'x', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'x', GOOGLE_SHEETS_CLIENT_ID: 'x', GOOGLE_SHEETS_CLIENT_SECRET: 'x' }))
    vi.stubEnv(name, value);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('[SEC-01] the list of fields', () => {
  it('knows every step, trigger and action type there is', () => {
    expect(Object.keys(STEP_FIELDS).sort()).toEqual([...IMPLEMENTED_NODE_TYPES].sort());
    expect(Object.keys(TRIGGER_FIELDS).sort()).toEqual([...FLOW_TRIGGER_TYPES].sort());
    expect([...FILE_ACTION_TYPES].sort()).toEqual([...FLOW_ACTION_TYPES].sort());
    expect(IMPLEMENTED_NODE_TYPES.every(isFileStep) && FLOW_TRIGGER_TYPES.every(isFileTrigger)).toBe(true);
  });

  it.each(IMPLEMENTED_NODE_TYPES)('%s: comes back whole in another workspace, with names in the file and no id', (type) => {
    const timing: Required<NodeTiming> = { delay_seconds: 5, timeout_minutes: 10, after_timeout: 'other' };
    const { text, config, missing } = through(type, { ...STEPS[type], ...timing });
    expect(config).toEqual(clean({ ...inB(STEPS[type]), ...timing }));
    expect(missing).toEqual([]);
    for (const kind of REF_KINDS) if (kind !== 'template' && kind !== 'workspace_field') expect(text).not.toContain(id(kind));
  });

  it.each(FLOW_TRIGGER_TYPES)('trigger %s: the same', (type) => {
    const file = save(flow({ trigger_type: type, trigger_config: TRIGGERS[type] }));
    expect(load(file)).toMatchObject({ triggers: [{ trigger_type: type, config: clean(inB(TRIGGERS[type])) }], missing: [] });
    expect(JSON.stringify(file)).not.toMatch(/[ab]{8}-0000/);
  });

  it.each(IMPLEMENTED_NODE_TYPES)('%s: the editor stores no field that the list does not know', (type) => {
    const config = defaultConfigFor(type);
    expect(Object.keys(config).filter((key) => !Object.hasOwn(STEP_FIELDS[type], key))).toEqual([]);
  });

  it('keeps every ready-made flow as it is', () => {
    for (const t of listFlowTemplates()) {
      const source = flow({ name: t.name, trigger_type: t.trigger_type, trigger_config: t.trigger_config, entry_node_id: t.entry_node_id, channel_scope: flowTemplateChannels(t)[0], nodes: t.nodes.map((n) => node(n.node_key, n.node_type, n.config)) });
      const out = load(buildFlowFile([source], (_, value) => value));
      const refs = out.missing.filter((m) => m.reason === 'left_out' && m.kind !== 'post');
      expect(refs, t.name).toEqual([]);
      expect(out.nodes.map((n) => n.node_key), t.name).toEqual(source.nodes.map((n) => n.node_key));
      expect(out.nodes.map((n) => Object.keys(n.config).sort()), t.name).toEqual(source.nodes.map((n) => Object.keys(clean(n.config) as object).sort()));
    }
  });
});

describe('[SEC-02] what is never in a file', () => {
  it('puts no id into it, whatever field somebody stored it in', () => {
    const poison = (value: unknown): unknown => (typeof value === 'string' ? `${value} ${SECRET}` : Array.isArray(value) ? value.map(poison)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ['type', 'target', 'subject'].includes(k) ? v : poison(v)])) : value);
    for (const type of IMPLEMENTED_NODE_TYPES) {
      const text = JSON.stringify(save(step(type, { ...(poison(STEPS[type]) as object), unknown_field: 'secret-in-an-unknown-field', agent_id: MEMBER, assign_to: MEMBER, spreadsheet_id: 'sheet-secret-1' })));
      expect(text, type).not.toMatch(/9f8e7d6c|7a7a7a7a|unknown-field|sheet-secret|[ab]{8}-0000/);
    }
    for (const type of FLOW_TRIGGER_TYPES) {
      const text = JSON.stringify(save(flow({ trigger_type: type, trigger_config: { ...(poison(TRIGGERS[type]) as object), instagram_account_id: MEMBER, agent_id: MEMBER, ad_ids: ['120200001'], media_ids: ['17900000000000001'], story_ids: ['17900000000000002'],
        next_after: '2026-12-01T00:00:00Z', resolved_media_id: '17900000000000003', caption_code: 'bxab12', x: 'secret-in-an-unknown-field' } })));
      expect(text, type).not.toMatch(/9f8e7d6c|7a7a7a7a|unknown-field|1202000|1790000|bxab12|2026-12-01/);
    }
  });

  it('names no member, number, account, post, ad or sheet, and says so when it is loaded', () => {
    const left = (type: string, config: object) => through(type, config).missing.map((m) => [m.field, m.kind, m.reason]);
    expect(left('assign_agent', { mode: 'specific', agent_id: MEMBER })).toEqual([['agent_id', 'member', 'left_out']]);
    expect(left('handoff', { note: 'N', assign_to: MEMBER })).toEqual([['assign_to', 'member', 'left_out']]);
    expect(left('google_sheets', { op: 'insert_row', spreadsheet_id: '1AbC' })).toEqual([['spreadsheet_id', 'spreadsheet', 'left_out']]);
    const source = flow({ channel_scope: 'instagram', whatsapp_config_id: MEMBER, trigger_type: 'ig_comment', trigger_config: { post_scope: 'specific', media_ids: ['179'], instagram_account_id: MEMBER } });
    expect(load(save(source)).missing.map((m) => [m.trigger, m.step, m.field, m.kind])).toEqual([['ig_comment', null, 'instagram_account_id', 'account'], ['ig_comment', null, 'media_ids', 'post'], [null, null, 'number', 'number']]);
    expect(through('condition', { subject: 'system', subject_key: 'ig_username', operator: 'equals', value: 'one.customer' })).toMatchObject({ text: expect.not.stringContaining('one.customer'), config: { value: '' }, missing: [{ field: 'value', kind: 'customer' }] });
  });

  it('keeps only method, host, path and names of an API step', () => {
    const { text, config, missing } = through('api_request', { method: 'POST', url: 'https://user:pa55@api.example:8443/v1/orders?api_key=q-secret#h-secret', params: [{ key: 'token', value: 'p-secret' }],
      headers: [{ key: 'Authorization: Bearer', value: 'h-secret' }], body: '{"key":"b-secret"}', fallback_next: 'other' });
    expect(text).not.toMatch(/secret|pa55|user/);
    expect(config).toMatchObject({ method: 'POST', url: 'https://api.example:8443/v1/orders', params: [{ key: 'token', value: '' }], headers: [{ key: 'Authorization', value: '' }], body: '' });
    expect(missing.map((m) => [m.field, m.kind])).toEqual([['url', 'value'], ['params.0.value', 'value'], ['headers.0.value', 'value'], ['body', 'value']]);
  });

  it.each([
    ['https://hooks.example/services/T0ABCDEF1/B0ABCDEF2/abcDEFghiJKLmnoPQRstu', 'https://hooks.example/services'],
    ['https://bot.example/bot123456:AAsecret/sendMessage', 'https://bot.example'],
    ['https://graph.example/v20.0/109876543210987/messages', 'https://graph.example/v20.0'],
    [`https://api.example/things/${SECRET}/x`, 'https://api.example/things'],
    ['https://api.example/send-order-message-v2/{{vars.id}}', 'https://api.example/send-order-message-v2/{{vars.id}}'],
    // The key of a web hook is its path, also when it is short, in pieces or of letters only.
    ['https://hooks.zapier.com/hooks/catch/1234567/b3xyz12/', 'https://hooks.zapier.com/hooks'], ['https://hooks.zapier.com/x/12345678/abcdefg/', 'https://hooks.zapier.com/x'],
    ['https://n8n.example/webhook/abcdefghij', 'https://n8n.example/webhook'], ['https://n8n.example/webhook/', 'https://n8n.example/webhook/'],
    ['https://api.example/x/a1b2-c3d4-e5f6-g7h8', 'https://api.example/x'], ['https://api.example/x/1234-5678/y', 'https://api.example/x'], ['https://api.example/v20.0/v2/order-list-v3', 'https://api.example/v20.0/v2/order-list-v3'],
    // Only what is replaced when the step runs is a placeholder, with or without spaces.
    [`https://api.example/x/{{custom.${SECRET}}}`, 'https://api.example/x'], ['https://api.example/x/{{k8secretABCdefghij}}', 'https://api.example/x'], ['https://api.example/x/{{ vars.id/items', 'https://api.example/x'], ['https://{{keyinthehost}}.example/x', ''],
    ['https://user:pa/ss@api.example/x', ''], ['ftp://api.example', ''], ['https://app.example.test/api/media/object?bucket=flow-media&key=account-x', ''],
  ])('takes a key out of the path of an API step: %s', (url, kept) => {
    const out = through('api_request', { method: 'GET', url });
    expect(out.config?.url).toBe(kept);
    expect(out.missing.length).toBe(kept === url ? 0 : 1);
  });

  it('keeps a placeholder that is written with spaces', () => {
    const out = through('api_request', { method: 'GET', url: 'https://{{ workspace.host }}/orders/{{ vars.id }}/items' });
    expect(out).toMatchObject({ config: { url: 'https://{{workspace.host}}/orders/{{vars.id}}/items' }, missing: [] });
  });

  it.each([
    ['https://app.example.test/my-booking/tok', 'address'], ['https://APP.example.test./book/shop-of-a', 'address'], ['http://app.example.test', 'address'], ['https://go.example/c/abc', 'address'],
    [`/api/media/object?bucket=flow-media&key=account-${SECRET}%2Fa.png`, 'file'], ['https://app.example.test/api/media/object?key=x', 'file'], ['https://older.example/api/media/object?key=x', 'file'],
    ['https://bucket.store.example/a.png', 'file'], ['http://shop.example/a.png', 'address'], ['https://user:pw@shop.example/a.png', 'address'], ['https://shop.example/a.png?X-Amz-Signature=abc', 'address'], ['javascript:alert(1)', 'address'],
  ])('leaves out the address %s', (media_url, kind) => {
    const out = through('send_media', { media_type: 'image', media_url });
    expect(out.saved.media_url).toEqual({ left_out: kind });
    expect(out).toMatchObject({ config: { media_url: '' }, missing: [{ field: 'media_url', kind, reason: 'left_out' }] });
  });

  it('takes ids and own addresses out of a text and says which one to check', () => {
    const out = through('send_message', { text: `See https://app.example.test/api/media/object?key=1 and ${SECRET.slice(0, 20)}${SECRET}${SECRET.slice(20)} https://shop.example/x` });
    expect(out.text).not.toMatch(/9f8e7d6c|api\/media/);
    expect(out).toMatchObject({ config: { text: 'See  and  https://shop.example/x' }, missing: [{ field: 'text', kind: 'file' }] });
  });

  it("takes this app's own pages out of a text, with and without https", () => {
    const text = 'Book: https://app.example.test/book/shop-of-a or App.example.test/join/tok, https://go.example/c/abc. Or https://myapp.example.test/x, app.example.test.shop.example, me@app.example.test';
    const out = through('send_message', { text });
    expect(out).toMatchObject({ config: { text: 'Book:  or   Or https://myapp.example.test/x, app.example.test.shop.example, me@app.example.test' }, missing: [{ field: 'text', kind: 'address' }] });
  });

  it("leaves a customer's name, phone and e-mail out of a condition, and keeps what is about many", () => {
    const kept = (subject_key: string, operator: string | undefined, value: string, subject = 'contact_field', value2?: string) => { const out = through('condition', { subject, subject_key, operator, value, value2 }); return out.missing.length ? out.missing.map((m) => `${m.field} ${m.kind}`).join() : out.config?.value; };
    for (const [key, value] of [['phone', '+919876543210'], ['name', 'One Customer'], ['email', 'one@customer.example']]) for (const operator of ['equals', 'not_equals', undefined]) expect(kept(key, operator, value)).toBe('value customer');
    expect([kept('email', 'contains', 'one@customer.example'), kept('phone', 'contains', '98765 43210'), kept('phone', 'between', '9', 'contact_field', '9876543210')]).toEqual(['value customer', 'value customer', 'value2 customer']);
    expect([kept('email', 'contains', '@gmail.com'), kept('phone', 'contains', '+91'), kept('name', 'equals', '{{vars.name}}'), kept('company', 'equals', 'Acme'), kept('x', 'equals', '9876543210', 'var')]).toEqual(['@gmail.com', '+91', '{{vars.name}}', 'Acme', '9876543210']);
  });

  it('refuses a file that would still hold an id, and names the flow', () => {
    const flows = (text: string) => ({ format: 'f', version: 1, flows: [{ a: 'fine' }, { text }] });
    expect(JSON.parse(flowFileText(flows('fine'), ['One', 'Two']))).toEqual(flows('fine'));
    expect(() => flowFileText(flows(SECRET), ['One', 'Two'])).toThrow(expect.objectContaining({ code: 'cannot_be_saved', status: 409, detail: { flow: 'Two' } }));
  });

  it('says that a flow a step starts is not in the file', () => {
    const start = (flow_id: string) => [node('it', 'connect_flow', { flow_id })];
    const other = id('flow'), inside = id('flow', 'b');
    const file = JSON.parse(JSON.stringify(buildFlowFile([flow({ id: inside, nodes: start(other) }), flow({ id: MEMBER, nodes: start(inside) })], () => 'Same name')));
    expect(file.flows.map((f: { steps: { settings: object }[] }) => f.steps[0].settings)).toEqual([{ flow_id: { ref: 'flow', name: 'Same name', outside: true } }, { flow_id: { ref: 'flow', name: 'Same name' } }]);
    const asked: unknown[] = [];
    readFlowFile(file, (_, name, __, outside) => { asked.push([name, outside]); return { reason: 'no_match' }; });
    expect(asked).toEqual([['Same name', true], ['Same name', false]]);
  });

  it('gives a step or button whose key is an id a new one, the same everywhere', () => {
    const file = save(flow({ entry_node_id: SECRET, nodes: [node(SECRET, 'send_buttons', { text: 'T', buttons: [{ reply_id: MEMBER, title: 'A', next_node_key: 'step_1' }] }), node('step_1', 'actions', { actions: [{ type: 'add_to_email_list', consent_reply_id: MEMBER }], next_node_key: SECRET })] }));
    const out = load(file);
    expect(out.entry).toBe('step_2');
    expect(out.nodes[1].config).toEqual({ actions: [{ type: 'add_to_email_list', consent_reply_id: 'id_1' }], next_node_key: 'step_2' });
    expect(out.nodes[0].config).toMatchObject({ buttons: [{ reply_id: 'id_1', next_node_key: 'step_1' }] });
  });

  it('takes control characters out', () => {
    expect(load(save(step('send_message', { text: 'a\u0000b\ud800c\nd' }))).nodes[0].config).toEqual({ text: 'abc\nd' });
  });
});

describe('[SEC-03] what is not taken from a file', () => {
  const file = (settings: object, type = 'send_message') => ({ format: 'bodhinox-flows', version: 1, flows: [{ name: 'F', channel: 'whatsapp', triggers: [{ type: 'manual', settings: {} }], entry: 'a', steps: [{ key: 'a', type, x: 1, y: 2, settings }], settings: {}, notes: [] }] });
  /** The config without its marks, which are exactly the fields in `missing`. */
  const taken = (settings: object, type: string) => { const out = load(file(settings, type)); expect(openToFill(out.nodes[0].config)).toEqual([...new Set(out.missing.map((m) => m.field))]); return { config: withToFill(out.nodes[0].config, {}), missing: out.missing.map((m) => `${m.field} ${m.kind} ${m.reason}`) }; };

  it('ids, values, members, own files and unknown fields typed in by hand', () => {
    expect(taken({ mode: 'add', tag_id: SECRET, evil: 1 }, 'set_tag')).toEqual({ config: { mode: 'add', tag_id: '' }, missing: ['tag_id tag left_out'] });
    expect(taken({ mode: 'add', tag_id: { ref: 'tag', name: 'Nobody' } }, 'set_tag')).toEqual({ config: { mode: 'add', tag_id: '' }, missing: ['tag_id tag no_match'] });
    expect(taken({ mode: 'add', tag_id: { ref: 'flow', name: 'x', id: SECRET } }, 'set_tag').missing).toEqual(['tag_id tag left_out']);
    expect(taken({ mode: 'specific', agent_id: MEMBER }, 'assign_agent')).toEqual({ config: { mode: 'specific' }, missing: ['agent_id member left_out'] });
    expect(taken({ headers: [{ key: 'X', value: 'typed' }], body: 'typed', url: 'https://x.example/?a=typed' }, 'api_request')).toEqual({ config: { url: 'https://x.example/', headers: [{ key: 'X', value: '' }], body: '' }, missing: ['url value left_out', 'headers.0.value value left_out', 'body value left_out'] });
    expect(taken({ text: `{{custom.${SECRET}|you}} ${SECRET}` }, 'send_message')).toEqual({ config: { text: '{{custom.|you}} ' }, missing: ['text id left_out'] });
    expect(taken({ text: '{{custom:Nobody|you}}, {{custom:%E0%A4%A}}' }, 'send_message')).toEqual({ config: { text: 'you, ' }, missing: ['text field no_match', 'text field no_match'] });
    expect(taken({ media_type: 'image', media_url: { left_out: 'file', kept: '/api/media/object?key=x' } }, 'send_media')).toEqual({ config: { media_type: 'image', media_url: '' }, missing: ['media_url file left_out'] });
    expect(taken({ text: ['no text'], next_node_key: 'not there' }, 'send_message')).toEqual({ config: { next_node_key: '' }, missing: [] });
    expect(load({ ...file({}), flows: [{ ...file({}).flows[0], id: SECRET, status: 'active', test_numbers: ['919999999999'], user_id: SECRET }] })).not.toHaveProperty('status');
  });

  it('an id that is put together from pieces', () => {
    const [head, tail] = [SECRET.slice(0, 24), SECRET.slice(28)], middle = SECRET.slice(24, 28);
    for (const piece of [`{{custom:nope|${middle}}}`, `{{custom:no{{custom:nope}}pe|${middle}}}`, `{{cus${MEMBER}tom:nope|${middle}}}`, `{{custom:{{custom:nope|n}}ope|${middle}}}`, `{{cus${MEMBER}tom:no${MEMBER}pe|${middle}}}`])
      for (const text of [`a {{custom.${head}${piece}${tail}}} b`, `${head}${piece}${tail}`]) expect(JSON.stringify(taken({ text }, 'send_message').config), text).not.toMatch(/9f8e7d6c-?1111-?4222-?8333-?444455556666|\{\{custom\.[0-9a-f]/);
    // Beside a field that is found, only that one's id is in the text.
    const found = `{{custom:${encodeURIComponent(nameOf('field', id('field'))!)}|x}}`;
    expect(taken({ text: `{{custom:nope|A}} ${found} ${SECRET} ${found}` }, 'send_message').config).toEqual({ text: `A {{custom.${id('field', 'b')}|x}}  {{custom.${id('field', 'b')}|x}}` });
  });

  it('characters PostgreSQL refuses, also behind a code or at a cut', () => {
    const names: string[] = [];
    readFlowFile(file({ text: '{{custom:a%00b|x}} {{custom:a%ED%A0%80b}}' }), (_, name) => { names.push(name); return { reason: 'no_match' }; });
    expect(names.join()).not.toMatch(/a/);
    const smile = '\u{1f600}', at = (n: number) => `${'x'.repeat(n - 1)}${smile}`, half = /[\ud800-\udbff](?![\udc00-\udfff])/;
    const f = file({ text: `{{custom:${encodeURIComponent(at(200))}}}` });
    const out = load({ ...f, flows: [{ ...f.flows[0], name: at(200), description: at(2000), notes: [{ text: at(1000), x: 0, y: 0 }] }] });
    expect([out.name.length, out.description?.length, out.notes[0].text.length, out.missing[0].name?.length]).toEqual([199, 1999, 999, 199]);
    for (const text of [out.name, out.description!, out.notes[0].text, out.missing[0].name!]) expect(text).not.toMatch(half);
  });

  it('further triggers that are too big for the editor to save', () => {
    const f = file({}, 'end'), more = (n: number) => ({ ...f, flows: [{ ...f.flows[0], triggers: [{ type: 'ig_ref', settings: {} }, { type: 'ig_ref', settings: { refs: ['x'.repeat(n)] } }] }] });
    expect(load(more(65_000)).triggers).toHaveLength(2);
    expect(codeOf(() => load(more(66_000)))).toBe('invalid_file');
  });

  it('a file that is not ours, too big, or has a step, trigger or setting that is unknown or switched off', () => {
    const f = file({ text: 'T' }), one = f.flows[0];
    const flows = (...list: unknown[]) => ({ ...f, flows: list });
    const run = (value: unknown) => codeOf(() => load(value));
    expect(run(f)).toBe('fine');
    for (const other of [null, [], 'x', {}, { format: 'other' }]) expect(run(other)).toBe('wrong_format');
    expect(run({ ...f, version: 0 })).toBe('unsupported_version');
    expect(run(flows())).toBe('invalid_file');
    expect(run(flows(...Array(50).fill(one)))).toBe('fine');
    expect(run(flows(...Array(51).fill(one)))).toBe('too_many_flows');
    const steps = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, type: 'end', settings: {} }));
    expect(run(flows({ ...one, steps: steps(200) }))).toBe('fine');
    expect(run(flows({ ...one, steps: steps(201) }))).toBe('too_many_steps');
    for (const bad of [{ name: ' ' }, { channel: 'any' }, { triggers: [] }, { triggers: Array(6).fill(one.triggers[0]) }, { steps: [one.steps[0], one.steps[0]] }, { steps: [{ ...one.steps[0], key: SECRET }] }, { steps: 'x' }]) expect(run(flows({ ...one, ...bad })), JSON.stringify(bad)).toBe('invalid_file');
    for (const type of ['send_contact', 'nope', 'constructor', 5]) expect(run(file({}, type as string))).toBe('unknown_step');
    for (const type of ['nope', 'toString']) expect(run(flows({ ...one, triggers: [{ type }] }))).toBe('unknown_trigger');
    expect(run(file({ actions: [{ type: 'delete_contact' }] }, 'actions'))).toBe('invalid_file');
    const rule = file({ template_name: { ref: 'template', name: 'x' }, fallback_rule: { steps: [] } }, 'send_template');
    expect(run(rule)).toBe('fine');
    for (const name of ['FLOW_EXTRA_STEPS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED', 'GOOGLE_SHEETS_ENABLED', 'AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'IG_SHARE_TRIGGER_ENABLED', 'INSTAGRAM_SHARE_TO_STORY_ENABLED']) vi.stubEnv(name, '');
    for (const type of ['send_location', 'send_sms', 'google_sheets']) expect(run(file({}, type))).toBe('step_not_enabled');
    for (const type of ['schedule', 'button_reply', 'ig_shared_post', 'ig_share_to_story']) expect(run(flows({ ...one, triggers: [{ type }] }))).toBe('trigger_not_enabled');
    expect(run(rule)).toBe('setting_not_enabled');
  });

  it('stays fast with a text, address or placeholder made to be slow', () => {
    const long = (part: string) => part.repeat(Math.floor(1_900_000 / part.length));
    const nested = 'abcdef01'.repeat(100_000);
    const started = Date.now();
    for (const text of [long('/api/media'), long('https://'), long('{{custom:a}} '), long('{{'), nested, long('12345678-'), long(' app.example.test/api/media/object?key=1')]) load(file({ text }));
    for (const url of [`https://x.example/?${long('token')}`, `https://x.example/${long('a-')}`, `https://${long('{{a}}')}`]) { load(file({ media_url: url }, 'send_media')); load(file({ url }, 'api_request')); }
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(load(file({ text: nested })).nodes[0].config.text).toBe('');
    expect(load(file({ text: long('{{custom:a}} ') })).missing).toHaveLength(1000);
    expect(taken({ text: 'see app.example.test/api/media/object?key=1' }, 'send_message').config).toEqual({ text: 'see ' });
  });

  it('very deep JSON, reserved names and control characters', () => {
    const deep = JSON.parse(`${'['.repeat(200_000)}${']'.repeat(200_000)}`);
    for (const bad of [deep, { ...file({}), x: deep }, JSON.parse('{"a":{"__proto__":{"admin":true}}}'), { constructor: 1 }, { a: ['\u0000'] }, { a: '\ud800' }, { 'a\u0001': 1 }]) expect(codeOf(() => checkJson(bad))).toBe('invalid_file');
    expect(codeOf(() => checkJson(file({ text: 'नमस्ते 👩‍👩‍👧\n\t' })))).toBe('fine');
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });
});

describe('[SEC-03][DUR-01] what a file could not bring over is never silently empty when the flow goes live', () => {
  /** The same config as somebody in the first workspace would have it, with every field in use. */
  const full = (type: string, config: object): object => ({ ...config, ...({ assign_agent: { agent_id: MEMBER }, handoff: { assign_to: MEMBER }, google_sheets: { spreadsheet_id: 'sheet' }, ad_click: { ad_ids: ['1202'] }, conversation_assigned: { agent_id: MEMBER },
    ig_comment: { media_ids: ['179'], next_after: '2026-12-01T00:00:00Z', caption_code: 'bxab12' }, ig_shared_post: { media_ids: ['179'] }, ig_story_reply: { story_ids: ['179'] },
    api_request: { url: 'https://api.example/hooks/abcdef', params: [{ key: 'page', value: '1' }], headers: [{ key: 'Authorization', value: 'k' }], body: '{"a":1}' },
    condition: { subject: 'contact_field', subject_key: 'phone', operator: 'equals', value: '+919876543210' } } as Record<string, object>)[type], ...(type.startsWith('ig_') && Object.hasOwn(TRIGGER_FIELDS, type) || type === 'default_reply' ? { instagram_account_id: MEMBER } : {}) });
  /** Worked out again by the app, or a copy of something else that is looked up. */
  const AGAIN = /^(template|resolved_media_id|code_after)$/;
  const leaves = (value: unknown, path = ''): [string, unknown][] => (value && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => leaves(item, path ? `${path}.${key}` : key)) : [[path, value]]);
  const at = (config: unknown, path: string) => path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], config);
  const nothing = () => ({ reason: 'no_match' as const });
  /** Every value of `source` that is not in `loaded` has a mark on it, or on a list or object around it. */
  const silent = (source: object, loaded: object) => { const open = openToFill(loaded); return leaves(source).filter(([path, value]) => value !== undefined && value !== '' && !AGAIN.test(path) && at(loaded, path) !== value && !open.some((mark) => path === mark || path.startsWith(`${mark}.`))).map(([path]) => path); };
  const refused = (out: LoadedFlow) => validateFlowForActivation({ name: out.name, trigger_type: out.triggers[0].trigger_type, trigger_config: out.triggers[0].config, extra_triggers: out.triggers.slice(1).map((t) => t), entry_node_id: out.entry, fallback_policy: out.settings, channel_scope: out.channel },
    out.nodes).filter((i) => i.code === 'toFill' && i.severity === 'error').map((i) => (i.scope === 'node' ? `${i.node_key} ${i.field}` : i.field));
  const loadWith = (source: FileFlowSource, names: typeof nameOf, lookup: Parameters<typeof readFlowFile>[1]) => { const file = JSON.parse(JSON.stringify(buildFlowFile([source], names))); checkJson(file); return clean(readFlowFile(file, lookup)[0]); };

  // In the workspace that saves the thing is gone (no name), or in the one that loads (no match).
  const cases = [['gone before saving', () => undefined], ['not found when loading', nameOf]] as const;
  it.each(IMPLEMENTED_NODE_TYPES)('step %s', (type) => {
    for (const [why, names] of cases) {
      const config = full(type, STEPS[type]), out = loadWith(step(type, config), names, nothing);
      expect(silent(config, out.nodes[0].config), why).toEqual([]);
      expect(refused(out), why).toEqual([...new Set(out.missing.map((m) => `it ${m.field}`))]);
      expect(out.missing.every((m) => m.reason === 'left_out' || why === cases[1][0])).toBe(true);
    }
    // With everything found, only what never is in a file is left to do.
    const all = loadWith(step(type, STEPS[type]), nameOf, find);
    expect([refused(all), Object.hasOwn(all.nodes[0].config, 'to_fill')]).toEqual([[], false]);
  });

  it.each(FLOW_TRIGGER_TYPES)('trigger %s, first and further', (type) => {
    for (const [why, names] of cases) {
      const config = full(type, TRIGGERS[type]);
      const out = loadWith(flow({ channel_scope: 'instagram', trigger_type: type, trigger_config: config, extra_triggers: [{ trigger_type: type, config: { ...config, other: 1 } }] }), names, nothing);
      for (const [i, trigger] of out.triggers.entries()) expect(silent(config, trigger.config), `${why} ${i}`).toEqual([]);
      const fields = [...new Set(out.missing.map((m) => m.field))];
      expect(refused(out), why).toEqual([...fields.map((field) => `trigger_config.${field}`), ...fields.map((field) => `extra_triggers.0.config.${field}`)]);
    }
    expect(refused(loadWith(flow({ trigger_type: type, trigger_config: TRIGGERS[type] }), nameOf, find))).toEqual([]);
  });

  it('the restrictions that would open a trigger to everybody', () => {
    const open = (trigger_type: string, trigger_config: object) => loadWith(flow({ trigger_type, trigger_config }), nameOf, nothing).triggers[0].config;
    expect(open('schedule', { schedule: '0 9 * * *', timezone: 'UTC', audience: { type: 'all', excludeTagIds: [id('tag')] } })).toMatchObject({ audience: { type: 'all', excludeTagIds: [] }, to_fill: { 'audience.excludeTagIds': true } });
    expect(open('ad_click', { ad_ids: ['1202'] })).toEqual({ to_fill: { ad_ids: true } });
    expect(open('form_submitted', { form_id: id('form') })).toEqual({ to_fill: { form_id: true } });
    expect(open('deal_stage_changed', { pipeline_id: id('pipeline'), to_stage_id: id('stage') })).toEqual({ to_fill: { pipeline_id: true, to_stage_id: true } });
    // A choice this version does not know, for example in a file of a newer one.
    expect(open('ig_comment', { post_scope: 'someday' })).toEqual({ to_fill: { post_scope: true } });
    expect(load({ format: 'bodhinox-flows', version: 1, flows: [{ name: 'F', channel: 'instagram', triggers: [{ type: 'ig_comment', settings: { post_scope: 'someday' } }], steps: [], settings: { entry_limit: 'sometimes' } }] }))
      .toMatchObject({ triggers: [{ config: { to_fill: { post_scope: true } } }], settings: { to_fill: { entry_limit: true } } });
  });

  it("the flow's number and its own settings", () => {
    const out = loadWith(flow({ whatsapp_config_id: MEMBER, fallback_policy: { on_unknown_reply: 'reprompt', fallback_message: { text: 'T', media_type: 'image', media_url: '/api/media/object?key=x' } } }), nameOf, find);
    expect(out.settings).toEqual({ on_unknown_reply: 'reprompt', fallback_message: { text: 'T', media_type: 'image', media_url: '' }, to_fill: { number: true, 'fallback_message.media_url': true } });
    expect(refused(out)).toEqual(['number', 'fallback_policy.fallback_message.media_url']);
    // Notes are only named: nothing runs with them.
    expect(loadWith(flow({ canvas_notes: [{ id: 'n', text: SECRET, x: 1, y: 2 }] }), nameOf, find)).toMatchObject({ settings: {}, missing: [{ field: 'notes.0.text' }] });
  });

  it('stays through being saved to a file and loaded again, for every step and trigger', () => {
    const again = (out: LoadedFlow): FileFlowSource => flow({ channel_scope: out.channel, trigger_type: out.triggers[0].trigger_type, trigger_config: out.triggers[0].config, fallback_policy: out.settings, entry_node_id: out.entry, nodes: out.nodes.map((n) => node(n.node_key, n.node_type, n.config)) });
    const sorted = (config: object) => openToFill(config).sort();
    for (const type of IMPLEMENTED_NODE_TYPES) {
      const once = loadWith(step(type, full(type, STEPS[type])), nameOf, nothing), twice = loadWith(again(once), () => undefined, nothing);
      expect(sorted(twice.nodes[0].config), type).toEqual(sorted(once.nodes[0].config));
      expect(withToFill(twice.nodes[0].config, {}), type).toEqual(withToFill(once.nodes[0].config, {}));
    }
    for (const type of FLOW_TRIGGER_TYPES) {
      const once = loadWith(flow({ whatsapp_config_id: MEMBER, trigger_type: type, trigger_config: full(type, TRIGGERS[type]) }), nameOf, nothing), twice = loadWith(again(once), () => undefined, nothing);
      expect([sorted(twice.triggers[0].config), withToFill(twice.triggers[0].config, {})], type).toEqual([sorted(once.triggers[0].config), withToFill(once.triggers[0].config, {})]);
      expect(twice.settings).toEqual(once.settings);
    }
    // Also when an older editor took the object around it away.
    expect(loadWith(flow({ trigger_type: 'schedule', trigger_config: { schedule: '0 9 * * *', to_fill: { 'audience.excludeTagIds': true } } }), nameOf, nothing).triggers[0].config).toMatchObject({ to_fill: { 'audience.excludeTagIds': true } });
  });
});
