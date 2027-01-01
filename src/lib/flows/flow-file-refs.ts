// A06 (127), "Flows as a file": the one list that says what each field of a step, a trigger and the flow's settings holds, so
// flow-file.ts knows what may stand in a file and how. A field that is not here is left out of the file and ignored when
// one is loaded. The types make a new step, trigger or field a compile error until it is listed here.
//
// Who adds a field: a thing of the workspace (tag, team, pipeline ...) is `ref`, an address `url`, a person, a phone number or
// an id of Meta or Google `omit`. Never `text` for those.
import type { CanvasNote, FallbackMessage, FlowAction, FlowActionType, FlowFallbackPolicy, FlowNodeConfig, FlowNodeType, FlowTriggerConfig, FlowTriggerType, IgCard, IgCardButton, NodeTiming, SendTemplateNodeConfig, AiGoal, AiGoalType, AiTask, ConditionRule } from './types';

// Here and not in flow-file.ts, which runs on the server only: the screens check a file before it is sent.
export const FLOW_FILE_FORMAT = 'bodhinox-flows';
export const FLOW_FILE_VERSION = 1;
/** `bytes`, `values` (every text, number, list and object) and `links` keep loading well under a second for a file made to be slow (flow-file.test.ts). */
export const FLOW_FILE_LIMITS = { bytes: 1024 * 1024, values: 100_000, links: 5_000, flows: 50, steps: 200, depth: 20, nameChars: 200, descriptionChars: 2000, sameFileSeconds: 60, missing: 1000 } as const;

/** Things of a workspace that a file names by kind and name. */
export const REF_KINDS = ['tag', 'field', 'segment', 'workspace_field', 'sequence', 'template', 'sms_template', 'form', 'service', 'location',
  'pipeline', 'stage', 'product', 'conversion', 'flow', 'team'] as const;
export type RefKind = (typeof REF_KINDS)[number];

/** What is left out of a file, besides a ref whose thing is gone. */
export const LEFT_OUT_KINDS = ['value', 'file', 'address', 'member', 'customer', 'number', 'account', 'post', 'ad', 'spreadsheet', 'id'] as const;
export type LeftOutKind = (typeof LEFT_OUT_KINDS)[number];

export type Spec =
  | { k: 'text' } | { k: 'num' } | { k: 'bool' } | { k: 'numText' }
  | { k: 'one'; of: readonly string[] }
  /** The key of a step of the same flow. */
  | { k: 'step' }
  /** An id the author gave (a button, a path); it only has to stay the same everywhere in the file. */
  | { k: 'token' }
  /** A public https address. */
  | { k: 'url' }
  /** API step: the address without sign-in, query and anything that looks like a key; the name of a header or parameter. */
  | { k: 'apiUrl' } | { k: 'apiName' }
  /** `opt`: without a match the field (or list entry) is left away instead of ''; the loaded flow is marked either way. `prefix`: only a value with it is a ref.
   *  `within`: the field beside it that holds the thing's parent (a stage's pipeline). `type`: only a custom field of this type will do. */
  | { k: 'ref'; kind: RefKind; opt?: true; prefix?: string; within?: string; type?: string }
  /** Never in a file; the loaded flow says that it must be filled in. */
  | { k: 'omit'; kind: LeftOutKind; empty?: string }
  /** Never in a file and nothing to fill in: worked out again by the app. */
  | { k: 'drop' }
  /** An action, goal or button of a type nobody listed: a file with one is refused. */
  | { k: 'unknown' }
  | { k: 'list'; of: Spec }
  | { k: 'obj'; of: Readonly<Record<string, Spec>> }
  /** An object with names chosen by the author. */
  | { k: 'map'; of: Spec }
  /** Depends on the fields beside it, or on the value itself. */
  | { k: 'pick'; by: (beside: Record<string, unknown>, value: unknown) => Spec };

type Fields<C> = { [K in keyof Required<C>]: Spec };
type ByType<U extends { type: string }> = { [T in U['type']]: Fields<Omit<Extract<U, { type: T }>, 'type'>> };

const text: Spec = { k: 'text' }, num: Spec = { k: 'num' }, bool: Spec = { k: 'bool' }, numText: Spec = { k: 'numText' };
const step: Spec = { k: 'step' }, token: Spec = { k: 'token' }, url: Spec = { k: 'url' }, drop: Spec = { k: 'drop' };
const one = (...of: string[]): Spec => ({ k: 'one', of });
const list = (of: Spec): Spec => ({ k: 'list', of });
const map = (of: Spec): Spec => ({ k: 'map', of });
const obj = <C>(of: Fields<C>): Spec => ({ k: 'obj', of });
const ref = (kind: RefKind, more: { opt?: true; prefix?: string; within?: string; type?: string } = {}): Spec => ({ k: 'ref', kind, ...more });
const omit = (kind: LeftOutKind, empty?: string): Spec => ({ k: 'omit', kind, ...(empty === undefined ? {} : { empty }) });
const pick = (by: Extract<Spec, { k: 'pick' }>['by']): Spec => ({ k: 'pick', by });
/** `{ channel, ... }` of a backup: other fields for each channel. One of a channel nobody listed is marked as still to fill in. */
type Backup = NonNullable<SendTemplateNodeConfig['fallback_rule']>['steps'][number];
const byChannel = (channels: { [C in Backup['channel']]: Fields<Omit<Extract<Backup, { channel: C }>, 'channel'>> }): Spec => pick((_, value) => {
  const channel = String((value as { channel?: unknown } | null)?.channel), known = Object.hasOwn(channels, channel);
  return { k: 'obj', of: { channel: one(...Object.keys(channels)), ...(known ? channels[channel as Backup['channel']] : {}) } };
});
/** `{ type, ... }` with other fields for each type. */
const byType = <U extends { type: string }>(types: ByType<U>): Spec => pick((_, value) => {
  const of = types as Record<string, Record<string, Spec>>;
  const type = String((value as { type?: unknown } | null)?.type);
  return Object.hasOwn(of, type) ? { k: 'obj', of: { type: one(type), ...of[type] } } : { k: 'unknown' };
});

const failed = { failure_next: step };
const fieldKey = (target: string): Spec => pick((beside) => (beside[target] === 'custom_field' ? ref('field') : text));
const saveTo = obj<{ target: string; key: string }>({ target: one('contact_field', 'custom_field'), key: fieldKey('target') });
const keyValues = list(obj<{ key: string; value: string }>({ key: { k: 'apiName' }, value: omit('value', '') }));
const smsValues = map(byType<{ type: 'static'; value: string } | { type: 'stop_link' }>({ static: { value: text }, stop_link: {} }));
const card = obj<IgCard>({
  title: text, subtitle: text, image_url: url, default_url: url,
  buttons: list(byType<IgCardButton>({
    web_url: { title: text, url }, postback: { title: text, reply_id: token, next_node_key: step }, buy: { title: text, amount_minor: num, currency: text },
  })),
});
const ask = { max_attempts: num, error_text: text, exhausted_next: step };
/** What a condition compares with: a thing of the workspace, a step, or a plain name. */
const SUBJECTS: Record<string, Spec> = {
  tag: ref('tag'), custom_field: ref('field'), segment: ref('segment'), sequence: ref('sequence'), workspace_field: ref('workspace_field'), link_click: step,
};
/** A whole e-mail address or phone number. */
const ONE_PERSON = /[^\s@]@[^\s@]+\.[^\s@]|(?:\d[\s().-]*){7}/;
const PLACEHOLDERS = /\{\{[^{}]*\}\}/g, DATES = /(?<![\d+.-])(?:(?:19|20)\d\d-\d\d?-\d\d?|\d\d?([.-])\d\d?\1(?:19|20)\d\d)(?![\d.-])/g;
/** The same in a custom field, which may also hold a date, and with "more than" or "between" an amount. */
const personInField = (operator: unknown, value: unknown) => typeof value === 'string' && !['gt', 'gte', 'lt', 'lte', 'between'].includes(String(operator))
  && ONE_PERSON.test(value.replace(PLACEHOLDERS, ' ').replace(DATES, ' '));
/** One customer's contact id or Instagram name, or the name, phone or e-mail a contact or a custom field must have; a placeholder is nobody's. */
const aboutOnePerson = (rule: Record<string, unknown>, value: unknown) => (rule.subject === 'system' ? rule.subject_key === 'contact_id' || rule.subject_key === 'ig_username'
  : rule.subject === 'custom_field' ? personInField(rule.operator, value) : rule.subject === 'contact_field' && ['name', 'phone', 'email'].includes(String(rule.subject_key)) && typeof value === 'string' && value.replace(PLACEHOLDERS, '').trim() !== ''
    && (['equals', 'not_equals'].includes(String(rule.operator ?? 'equals')) || ONE_PERSON.test(value)));
const rule: Fields<ConditionRule> = {
  subject: text, subject_key: pick((r) => (Object.hasOwn(SUBJECTS, String(r.subject)) ? SUBJECTS[String(r.subject)] : text)), operator: text,
  value: pick((r, value) => (aboutOnePerson(r, value) ? omit('customer', '') : text)), value2: pick((r, value) => (aboutOnePerson(r, value) ? omit('customer') : text)),
};

const ACTIONS: ByType<FlowAction> = {
  add_tag: { tag_id: ref('tag') },
  remove_tag: { tag_id: ref('tag') },
  set_field: { target: one('contact_field', 'custom_field'), key: fieldKey('target'), value: text },
  set_workspace_field: { key: ref('workspace_field'), mode: one('set', 'increment'), value: text },
  set_channel_consent: { channel: one('instagram', 'whatsapp'), state: one('opted_in', 'opted_out') },
  subscribe_sequence: { sequence_id: ref('sequence') },
  unsubscribe_sequence: { sequence_id: ref('sequence') },
  start_flow: { flow_id: ref('flow') },
  stop_flow: { flow_id: ref('flow') },
  pause_automations: { minutes: num },
  resume_automations: {},
  log_conversion: { event_type_id: ref('conversion') },
  set_conversation_status: { status: one('open', 'closed') },
  notify_team: { target: one('assignee', 'admins'), note: text },
  create_deal: { pipeline_id: ref('pipeline'), stage_id: ref('stage', { within: 'pipeline_id' }), title: text, value: num },
  move_deal_stage: { pipeline_id: ref('pipeline'), stage_id: ref('stage', { within: 'pipeline_id' }), status: one('won', 'lost') },
  add_to_email_list: { consent_reply_id: token },
  create_discount_code: { percent: num, hours: num, var_key: text },
  create_ticket: { subject: text, priority: one('low', 'normal', 'high', 'urgent'), team_id: ref('team', { opt: true }) },
};
const actions = list(byType<FlowAction>(ACTIONS));
export const FILE_ACTION_TYPES = Object.keys(ACTIONS) as FlowActionType[];

const GOALS: { [T in AiGoalType]: Fields<Omit<Extract<AiGoal, { type: T }>, 'type'>> } = {
  share_link: { url, label: text }, grow_followers: {},
  capture_lead: { fields: list(ref('field', { prefix: 'custom:', opt: true })), on_refusal: one('handoff', 'continue') },
};

/** Settings any step may carry. */
export const TIMING_FIELDS: Fields<NodeTiming> = { delay_seconds: num, timeout_minutes: num, after_timeout: step };

export const STEP_FIELDS: { [T in FlowNodeType]: Fields<Extract<FlowNodeConfig, { node_type: T }>['config']> } = {
  start: { next_node_key: step },
  send_message: { text, alt_texts: list(text), next_node_key: step, ...failed },
  send_buttons: {
    text, header_text: text, footer_text: text, buttons: list(obj<{ reply_id: string; title: string; next_node_key: string }>({ reply_id: token, title: text, next_node_key: step })),
    link_buttons: list(obj<{ title: string; url: string }>({ title: text, url })), track_clicks: bool, ...failed,
  },
  send_list: {
    text, button_label: text, header_text: text, footer_text: text, ...failed,
    sections: list(obj<{ title: string; rows: unknown }>({ title: text, rows: list(obj<{ reply_id: string; title: string; description: string; next_node_key: string }>({
      reply_id: token, title: text, description: text, next_node_key: step })) })),
  },
  send_media: { media_type: text, media_url: url, caption: text, filename: text, next_node_key: step, ...failed },
  send_location: { latitude: numText, longitude: numText, name: text, address: text, next_node_key: step, ...failed },
  // `template` is a copy of the workspace's own; the loaded step gets the one of the template it finds.
  send_sms: { sms_template_id: ref('sms_template'), template: drop, values: smsValues, next_node_key: step, ...failed },
  collect_input: {
    prompt_text: text, var_key: text, validation: text, regex: text, min: num, max: num, skip_label: text, skip_next: step, expire_after_hours: num, next_node_key: step,
    save_to: saveTo, skip_if_known: bool, on_success_actions: actions, date_quick: list(one('today', 'tomorrow')), date_calendar: bool,
    date_window: one('future', 'any'), date_max_days: num, date_skip_closed: bool, ...ask, ...failed,
  },
  condition: { ...rule, match: one('all', 'any'), rules: list(obj<ConditionRule>(rule)), timezone: text, contact_timezone: bool, true_next: step, false_next: step, follow_remember: bool, follow_max_tries: num },
  set_tag: { mode: one('add', 'remove'), tag_id: ref('tag'), next_node_key: step },
  set_attribute: { target: one('var', 'contact_field', 'custom_field'), key: fieldKey('target'), value: text, next_node_key: step },
  ask_media: { prompt_text: text, media_types: list(text), var_key: text, skip_label: text, skip_next: step, next_node_key: step, ...ask, ...failed },
  ask_location: { prompt_text: text, var_key: text, next_node_key: step, ...ask, ...failed },
  ask_address: { prompt_text: text, var_key: text, next_node_key: step, ...ask, ...failed },
  send_form: { form_id: ref('form'), cta: text, body: text, header: text, footer: text, var_key: text, next_node_key: step, ...failed },
  send_product: { product_retailer_id: ref('product'), body_text: text, footer_text: text, button_text: text, next_node_key: step, ...failed },
  send_product_list: {
    header_text: text, body_text: text, footer_text: text, next_node_key: step, ...failed,
    sections: list(obj<{ title: string; product_retailer_ids: string[] }>({ title: text, product_retailer_ids: list(ref('product', { opt: true })) })),
  },
  send_catalog: { body_text: text, footer_text: text, thumbnail_product_retailer_id: ref('product', { opt: true }), next_node_key: step, ...failed },
  payment_link: {
    amount: text, currency: text, description: text, message: text, expire_minutes: num, link_order: bool, method: one('link', 'pay_in_chat'),
    paid_next: step, expired_next: step, failed_next: step,
  },
  book_appointment: {
    service_ids: list(ref('service', { opt: true })), service_mode: one('online', 'offline'), location_id: ref('location', { opt: true }), staff_mode: one('any', 'choose'),
    days_ahead: num, success_next: step, unavailable_next: step, cancelled_next: step,
  },
  ai_reply: {
    instructions: text, use_knowledge: bool, max_turns: num, var_key: text, confidence_threshold: num, next_node_key: step, handoff_next: step, finish_next: step,
    goals: list(byType<AiGoal>(GOALS)), goal_text: text, tasks: list(obj<AiTask>({ text, save_to: saveTo })), context: text,
  },
  conversion_event: { event_name: text, value_var: text, currency: text, next_node_key: step },
  send_storefront_link: { message: text, ttl_hours: num, purpose: one('shop', 'status'), next_node_key: step, failed_next: step },
  send_template: {
    template_name: ref('template'), language: text, body_params: list(text), next_node_key: step, offer_expires_in_minutes: num, coupon_code: text, card_params: list(list(text)), ...failed,
    buttons: list(obj<{ index: number; reply_id: string; title: string; next_node_key: string }>({ index: num, reply_id: token, title: text, next_node_key: step })),
    location: obj<{ latitude: unknown; longitude: unknown; name: string; address: string }>({ latitude: numText, longitude: numText, name: text, address: text }),
    fallback_rule: obj<NonNullable<SendTemplateNodeConfig['fallback_rule']>>({
      steps: list(byChannel({ sms: { template_id: ref('sms_template'), values: smsValues }, email: { subject: text, text, values: map(byType<{ type: 'static'; value: string }>({ static: { value: text } })) } })), on_marketing_limit: bool,
    }),
  },
  api_request: {
    method: one('GET', 'POST', 'PUT', 'PATCH', 'DELETE'), url: { k: 'apiUrl' }, params: keyValues, headers: keyValues, body: omit('value', ''),
    mappings: list(obj<{ path: string; var_key: string }>({ path: text, var_key: text })),
    routes: list(obj<{ status: string; next_node_key: string }>({ status: text, next_node_key: step })), fallback_next: step,
  },
  connect_flow: { flow_id: ref('flow') },
  assign_agent: { mode: one('specific', 'round_robin'), agent_id: omit('member'), next_node_key: step },
  ig_comment_reply: { replies: list(text), next_node_key: step },
  ig_private_reply: { text, alt_texts: list(text), opt_in_label: text, next_node_key: step, opener: one('text', 'card'), card, skip_when_open: bool },
  send_card: { card, next_node_key: step, track_clicks: bool, ...failed },
  send_gallery: { cards: list(card), next_node_key: step, track_clicks: bool, ...failed },
  actions: { actions, next_node_key: step },
  randomizer: { paths: list(obj<{ id: string; weight: number; next_node_key: string }>({ id: token, weight: num, next_node_key: step })), sticky: bool },
  smart_delay: {
    mode: one('duration', 'until_date'), amount: num, unit: one('seconds', 'minutes', 'hours', 'days'), amount_field_id: ref('field', { opt: true }), date: text,
    date_field_id: ref('field', { opt: true }), offset_minutes: num, timezone: text, contact_timezone: bool, next_node_key: step,
    send_window: obj<{ from: string; to: string; weekdays: number[] }>({ from: text, to: text, weekdays: list(num) }),
  },
  google_sheets: {
    op: one('insert_row', 'get_row', 'update_row'), spreadsheet_id: omit('spreadsheet', ''), sheet: text, next_node_key: step, failure_next: step,
    match: obj<{ column: string; value: string }>({ column: text, value: text }), columns: list(obj<{ column: string; value: string }>({ column: text, value: text })),
    var_map: list(obj<{ column: string; var_key: string }>({ column: text, var_key: text })),
  },
  handoff: { note: text, assign_to: omit('member') },
  end: {},
};

const often = one('every_time', 'once_per_24h'), igMode = one('contains', 'exact'), commentMode = one('contains', 'exact', 'word', 'starts_with');
const igAccount = { instagram_account_id: omit('account') };
const orderSource = { source: text }, services = { service_ids: list(ref('service', { opt: true })) };

export const TRIGGER_FIELDS: { [T in FlowTriggerType]: Fields<Extract<FlowTriggerConfig, { trigger_type: T }>['config']> } = {
  keyword: { keywords: list(text), match_type: text, intent: text, case_sensitive: bool, pattern: text, icebreaker: bool },
  first_inbound_message: { webchat_when: one('any', 'prechat_submitted') },
  manual: {},
  template_reply: { template_name: ref('template'), buttons: list(text) },
  order_received: {},
  ad_click: { ad_ids: omit('ad') },
  default_reply: { frequency: often, every_days: num, skip_story_replies: bool, ...igAccount },
  // The post itself, the time "next post" was chosen and the caption code belong to one account: chosen again after loading.
  ig_comment: {
    ...igAccount, post_scope: one('any', 'specific', 'next', 'caption_code', 'ad'), media_ids: omit('post'), next_after: omit('post'), resolved_media_id: drop, any_ad: bool,
    caption_code: omit('post'), code_after: drop, include_keywords: list(text), include_mode: commentMode, include_typos: bool, include_keywords_2: list(text),
    exclude_keywords: list(text), exclude_mode: commentMode,
    public_replies: list(text), public_reply_when: one('always', 'dm_refused'), reply_delay_seconds: num, comment_frequency: one('first_per_post', 'every_comment'),
  },
  ig_story_reply: { ...igAccount, story_ids: omit('post'), keywords: list(text), match_mode: igMode, reactions: bool },
  ig_story_mention: { ...igAccount, frequency: often },
  ig_live_comment: { ...igAccount, keywords: list(text), match_mode: igMode, reply_delay_seconds: num },
  ig_ref: { ...igAccount, refs: list(text) },
  ig_share_to_story: { ...igAccount, frequency: often },
  ig_shared_post: { ...igAccount, media_ids: omit('post'), frequency: often, reply_delay_seconds: num },
  contact_created: {},
  tag_added: { tag_id: ref('tag') },
  outside_hours: { frequency: often },
  order_created: orderSource, order_paid: orderSource, order_shipped: orderSource, order_delivered: orderSource,
  order_returned: {}, payment_received: {}, payment_failed: {}, refund_completed: {}, cart_abandoned: {},
  form_submitted: { form_id: ref('form', { opt: true }) },
  deal_stage_changed: { pipeline_id: ref('pipeline', { opt: true }), to_stage_id: ref('stage', { opt: true, within: 'pipeline_id' }) },
  appointment_booked: services, appointment_cancelled: services, appointment_rescheduled: services, appointment_completed: services, appointment_no_show: services,
  tag_removed: { tag_id: ref('tag') },
  field_changed: { field: ref('field', { prefix: 'custom:' }) },
  conversation_assigned: { agent_id: omit('member') },
  contact_date: { field_id: ref('field', { type: 'date' }), yearly: bool, hour: num, days_before: num },
  message_received: {},
  button_reply: { reply_ids: list(token) },
  schedule: {
    schedule: text, timezone: text, once_per_contact: bool,
    // lib/automations/scheduled-contract.ts
    audience: obj<{ type: string; tagIds: string[]; excludeTagIds: string[]; segmentId: string; customField: unknown }>({
      type: one('all', 'tags', 'custom_field', 'segment'), tagIds: list(ref('tag', { opt: true })), excludeTagIds: list(ref('tag', { opt: true })), segmentId: ref('segment'),
      customField: obj<{ fieldId: string; operator: string; value: string }>({ fieldId: ref('field'), operator: text, value: pick((filter, value) => (personInField(filter.operator, value) ? omit('customer', '') : text)) }),
    }),
  },
};

export const SETTINGS_FIELDS: Fields<FlowFallbackPolicy> = {
  on_unknown_reply: one('reprompt', 'handoff', 'ignore', 'ai'), max_reprompts: num, on_timeout_hours: num, on_exhaust: one('handoff', 'end'), entry_limit: numText,
  fallback_message: obj<FallbackMessage>({ text, media_type: one('image', 'video'), media_url: url }),
};

/** Notes get new ids when they are loaded. */
export const NOTE_FIELDS: Fields<Omit<CanvasNote, 'id'>> = { text, x: num, y: num };
