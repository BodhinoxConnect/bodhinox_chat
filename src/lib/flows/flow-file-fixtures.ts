// A06 (127): every step and trigger with every setting, and the things they point at. For flow-file.test.ts and the editor's to-fill-ui.test.tsx.
import { REF_KINDS, type RefKind } from './flow-file-refs';
import type { FlowNodeConfig, FlowNodeType, FlowTriggerConfig, FlowTriggerType } from './types';

/** The thing of a kind in the workspace that saves (`a`) and in the one that loads (`b`). */
export const id = (kind: RefKind, side: 'a' | 'b' = 'a') => (kind === 'template' || kind === 'workspace_field' ? `my_${kind}` : kind === 'product' ? `SKU-${side}`
  : `${side.repeat(8)}-0000-4000-8000-${String(REF_KINDS.indexOf(kind)).padStart(12, '0')}`);
export const nameOf = (kind: RefKind, value: string) => (value === id(kind) ? (kind === 'template' || kind === 'workspace_field' ? value : `My ${kind} | {é}`) : undefined);
export const find = (kind: RefKind, name: string, parent?: string) => (name === nameOf(kind, id(kind)) && (parent === undefined || parent === (kind === 'field' ? 'date' : id('pipeline', 'b'))) ? { id: id(kind, 'b') } : { reason: 'no_match' as const });
export const inB = <T,>(config: T): T => JSON.parse(REF_KINDS.reduce((text, kind) => text.replaceAll(id(kind), id(kind, 'b')), JSON.stringify(config)));
export const SECRET = '9f8e7d6c-1111-4222-8333-444455556666';
export const MEMBER = '7a7a7a7a-1111-4222-8333-444455556666';

type StepConfig<T extends FlowNodeType> = Required<Extract<FlowNodeConfig, { node_type: T }>['config']>;
type TriggerConfig<T extends FlowTriggerType> = Required<Extract<FlowTriggerConfig, { trigger_type: T }>['config']>;
const next = { next_node_key: 'other' }, failed = { failure_next: 'other' }, ask = { max_attempts: 3, error_text: 'Again', exhausted_next: 'other' };
const custom = `Hi {{contact.name}} {{custom.${id('field')}|there}} {{vars.x}} {{ workspace.${id('workspace_field')} }}`;
const saveTo = { target: 'custom_field' as const, key: id('field') };
const cond = { subject: 'tag' as const, subject_key: id('tag'), operator: 'present' as const, value: 'a', value2: 'b' };
const smsValues = { name: { type: 'static' as const, value: custom }, link: { type: 'stop_link' as const } };
const card = { title: 'T', subtitle: 'S', image_url: 'https://shop.example/a.png', default_url: 'https://shop.example/{{vars.x}}', buttons: [
  { type: 'web_url' as const, title: 'Open', url: 'https://shop.example/?utm_source=ig' }, { type: 'postback' as const, title: 'Go', reply_id: 'go', next_node_key: 'other' },
  { type: 'buy' as const, title: 'Buy', amount_minor: 9900, currency: 'INR' }] };

/** Every kind of backup with every field: one that is new is a type error here. */
type Backup = NonNullable<StepConfig<'send_template'>['fallback_rule']>['steps'][number];
const BACKUPS: { [C in Backup['channel']]: Required<Extract<Backup, { channel: C }>> } = {
  sms: { channel: 'sms', template_id: id('sms_template'), values: smsValues }, email: { channel: 'email', subject: 'Order for {{name}}', text: 'Hi {{name}}', values: { name: smsValues.name } } };
const BACKUP = { steps: Object.values(BACKUPS), on_marketing_limit: true };

/** Every step with every field. `Required` makes a new field a type error here too. */
export const STEPS: { [T in FlowNodeType]: StepConfig<T> } = {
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
    timezone: 'Asia/Kolkata', contact_timezone: true, true_next: 'other', false_next: 'other', follow_remember: true, follow_max_tries: 3 },
  set_tag: { mode: 'add', tag_id: id('tag'), ...next },
  set_attribute: { target: 'custom_field', key: id('field'), value: 'V', ...next },
  ask_media: { prompt_text: 'Q', media_types: ['image'], var_key: 'm', skip_label: 'Skip', skip_next: 'other', ...next, ...ask, ...failed },
  ask_location: { prompt_text: 'Q', var_key: 'l', ...next, ...ask, ...failed },
  ask_address: { prompt_text: 'Q', var_key: 'a', ...next, ...ask, ...failed },
  send_form: { form_id: id('form'), cta: 'Open', body: 'B', header: 'H', footer: 'F', var_key: 'f', ...next, ...failed },
  send_product: { product_retailer_id: id('product'), body_text: 'B', footer_text: 'F', button_text: 'T', ...next, ...failed },
  send_product_list: { header_text: 'H', body_text: 'B', footer_text: 'F', sections: [{ title: 'S', product_retailer_ids: [id('product')] }], ...next, ...failed },
  send_catalog: { body_text: 'B', footer_text: 'F', thumbnail_product_retailer_id: id('product'), ...next, ...failed },
  payment_link: { amount: '499', currency: 'INR', description: 'D', message: 'M', expire_minutes: 60, link_order: true, method: 'pay_in_chat', paid_next: 'other', expired_next: 'other', failed_next: 'other' },
  book_appointment: { service_ids: [id('service')], service_mode: 'online', location_id: id('location'), staff_mode: 'choose', days_ahead: 7, success_next: 'other', unavailable_next: 'other', cancelled_next: 'other' },
  ai_reply: { instructions: 'I', use_knowledge: true, max_turns: 3, var_key: 'v', confidence_threshold: 0.5, ...next, handoff_next: 'other', finish_next: 'other', goal_text: 'G', context: 'C', tasks: [{ text: 'T', save_to: saveTo }],
    goals: [{ type: 'share_link', url: 'https://shop.example', label: 'L' }, { type: 'grow_followers' }, { type: 'capture_lead', fields: ['name', `custom:${id('field')}`], on_refusal: 'handoff' }] },
  conversion_event: { event_name: 'Purchase', value_var: 'v', currency: 'INR', ...next },
  send_storefront_link: { message: 'M', ttl_hours: 24, purpose: 'shop', ...next, failed_next: 'other' },
  send_template: { template_name: id('template'), language: 'en', body_params: [custom], buttons: [{ index: 0, reply_id: 'tpl_1', title: 'Yes', ...next }], ...next, location: { latitude: 1, longitude: '2', name: 'N', address: 'A' },
    offer_expires_in_minutes: 60, coupon_code: 'SAVE', card_params: [['a'], ['b']], fallback_rule: BACKUP, ...failed },
  api_request: { method: 'POST', url: 'https://api.example/v1/orders/{{vars.order}}', params: [{ key: 'page', value: '' }], headers: [{ key: 'Authorization', value: '' }], body: '', mappings: [{ path: 'data.items.0.id', var_key: 'o' }],
    routes: [{ status: '2xx', ...next }], fallback_next: 'other' },
  connect_flow: { flow_id: id('flow') },
  assign_agent: { mode: 'specific', agent_id: undefined as never, ...next },
  ig_comment_reply: { replies: ['A', 'B'], ...next },
  ig_private_reply: { text: 'T', alt_texts: ['U'], opt_in_label: 'O', ...next, opener: 'card', card, skip_when_open: true },
  send_card: { card, ...next, track_clicks: true, ...failed },
  send_gallery: { cards: [card, card], ...next, track_clicks: true, ...failed },
  actions: { ...next, actions: [
    { type: 'add_tag', tag_id: id('tag') }, { type: 'remove_tag', tag_id: id('tag') }, { type: 'set_field', target: 'custom_field', key: id('field'), value: custom }, { type: 'set_workspace_field', key: id('workspace_field'), mode: 'increment', value: '1' },
    { type: 'set_channel_consent', channel: 'instagram', state: 'opted_in' }, { type: 'subscribe_sequence', sequence_id: id('sequence') }, { type: 'unsubscribe_sequence', sequence_id: id('sequence') }, { type: 'start_flow', flow_id: id('flow') },
    { type: 'stop_flow', flow_id: id('flow') }, { type: 'pause_automations', minutes: null }, { type: 'resume_automations' }, { type: 'log_conversion', event_type_id: id('conversion') }, { type: 'set_conversation_status', status: 'closed' },
    { type: 'notify_team', target: 'admins', note: 'N' }, { type: 'create_deal', pipeline_id: id('pipeline'), stage_id: id('stage'), title: 'T', value: 5 }, { type: 'move_deal_stage', pipeline_id: id('pipeline'), stage_id: id('stage'), status: 'won' },
    { type: 'add_to_email_list', consent_reply_id: 'yes' }, { type: 'create_discount_code', percent: 10, hours: 24, var_key: 'code' }, { type: 'create_ticket', subject: 'S', priority: 'high', team_id: id('team') }] },
  randomizer: { sticky: true, paths: Array.from({ length: 12 }, (_, i) => ({ id: String.fromCharCode(65 + i), weight: i ? 8 : 12, ...next })) },
  smart_delay: { mode: 'duration', amount: 2, unit: 'hours', amount_field_id: id('field'), date: '2027-01-01T09:00', date_field_id: id('field'), offset_minutes: -5, send_window: { from: '09:00', to: '18:00', weekdays: [1, 2] },
    timezone: 'Asia/Dubai', contact_timezone: true, ...next },
  google_sheets: { op: 'get_row', spreadsheet_id: '', sheet: 'Tab', match: { column: 'A', value: 'v' }, columns: [{ column: 'B', value: 'w' }], var_map: [{ column: 'C', var_key: 'c' }], ...next, ...failed },
  handoff: { note: 'N', assign_to: undefined as never },
  end: {},
};
const services = { service_ids: [id('service')] }, ig = { instagram_account_id: undefined as never };
export const TRIGGERS: { [T in FlowTriggerType]: TriggerConfig<T> } = {
  keyword: { keywords: ['hi'], match_type: 'word', intent: 'I', case_sensitive: true, pattern: '^a', icebreaker: true },
  first_inbound_message: { webchat_when: 'any' }, manual: {}, template_reply: { template_name: id('template'), buttons: ['Yes'] }, order_received: {}, ad_click: { ad_ids: undefined as never }, default_reply: { ...ig, frequency: 'once_per_24h', every_days: 7, skip_story_replies: true },
  ig_comment: { ...ig, post_scope: 'ad', media_ids: undefined as never, next_after: undefined as never, resolved_media_id: undefined as never, any_ad: true, caption_code: undefined as never, code_after: undefined as never, include_keywords: ['a'], include_mode: 'word', include_typos: true, include_keywords_2: ['c'],
    exclude_keywords: ['b'], exclude_mode: 'starts_with', public_replies: ['P'], public_reply_when: 'always', reply_delay_seconds: 5, comment_frequency: 'every_comment' },
  ig_story_reply: { ...ig, story_ids: undefined as never, keywords: ['a'], match_mode: 'exact', reactions: true }, ig_story_mention: { ...ig, frequency: 'every_time' }, ig_live_comment: { ...ig, keywords: ['a'], match_mode: 'exact', reply_delay_seconds: 5 },
  ig_ref: { ...ig, refs: ['summer'] }, ig_share_to_story: { ...ig, frequency: 'every_time' }, ig_shared_post: { ...ig, media_ids: undefined as never, frequency: 'every_time', reply_delay_seconds: 5 },
  contact_created: {}, tag_added: { tag_id: id('tag') }, outside_hours: { frequency: 'once_per_24h' }, order_created: { source: 'shopify' }, order_paid: { source: 's' }, order_shipped: { source: 's' }, order_delivered: { source: 's' }, order_returned: {},
  payment_received: {}, payment_failed: {}, refund_completed: {}, form_submitted: { form_id: id('form') }, deal_stage_changed: { pipeline_id: id('pipeline'), to_stage_id: id('stage') }, cart_abandoned: {}, appointment_booked: services, appointment_cancelled: services, appointment_rescheduled: services,
  appointment_completed: services, appointment_no_show: services, tag_removed: { tag_id: id('tag') }, field_changed: { field: `custom:${id('field')}` }, conversation_assigned: { agent_id: undefined as never }, contact_date: { field_id: id('field'), yearly: true, hour: 9, days_before: 3 },
  message_received: {}, button_reply: { reply_ids: ['yes'] },
  schedule: { schedule: '0 9 * * *', timezone: 'Asia/Kolkata', once_per_contact: true, audience: { type: 'tags', tagIds: [id('tag')], excludeTagIds: [id('tag')] } },
};
