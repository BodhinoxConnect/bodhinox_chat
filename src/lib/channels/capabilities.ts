// What each channel can do (Phase 11, Stage 1). Pure: no I/O, safe to import
// from client components. Flow publish (validate.ts), the runtime engine
// guard, the flow editor, the automation builder and validator and the
// Instagram composer all read this one registry: the per-channel trigger,
// node, automation-trigger and automation-step palettes live only here.
import type { FlowChannelScope, FlowNodeType, FlowTriggerConfig } from '@/lib/flows/types';
import type { AutomationStepType, AutomationTriggerType, Channel, ConversationChannel, FlowChannel } from '@/types';
import { INSTAGRAM_LIMITS, quickRepliesFit, utf8Bytes, type QuickReply } from '@/lib/instagram/graph-limits';
import { MESSENGER_LIMITS, MESSENGER_MEDIA_FILE, messengerQuickRepliesFit } from '@/lib/messenger/limits';
import { WEBCHAT_MAX_TEXT } from '@/lib/webchat/config';

export type { Channel, ConversationChannel };
/** The app's channel sections. */
export const CHANNELS: readonly Channel[] = ['whatsapp', 'instagram'];
/** left-e, v2.3-g: the channels a flow can run on. Website chat and Messenger are not app sections, so they are not in CHANNELS. */
export const FLOW_CHANNELS: readonly FlowChannel[] = ['whatsapp', 'instagram', 'webchat', 'messenger'];

export function isChannel(value: unknown): value is Channel {
  return typeof value === 'string' && (CHANNELS as readonly string[]).includes(value);
}

/**
 * Does a flow with this scope run on this channel? Absent scope (pre-Phase 11 rows) is WhatsApp. 'any' is
 * WhatsApp and Instagram, never website chat or Messenger: a legacy flow must not start talking to anonymous visitors or on a new channel.
 */
export function scopeIncludes(scope: FlowChannelScope | null | undefined, channel: ConversationChannel): boolean {
  const s = scope ?? 'whatsapp';
  return s === channel || (s === 'any' && isChannel(channel));
}

/** v2.3-g: a scope with its own switch and its own flow list in the channel's settings; such a flow is made there and never changes channel. */
export function isOwnScope(scope: unknown): scope is 'webchat' | 'messenger' {
  return scope === 'webchat' || scope === 'messenger';
}

/** The channels a scope covers. */
export function scopeChannels(scope: FlowChannelScope | null | undefined): FlowChannel[] {
  return FLOW_CHANNELS.filter((c) => scopeIncludes(scope, c));
}

/** 'yes': runs as on WhatsApp; 'conditional': runs only when its config fits; 'no': unavailable. */
export type NodeSupport = 'yes' | 'conditional' | 'no';

/** Instagram support per flow node (design section 8; Stage 2 adds the Instagram-only steps and opens ai_reply). */
export const INSTAGRAM_NODE_SUPPORT: Record<FlowNodeType, NodeSupport> = {
  start: 'yes',
  send_message: 'yes',
  send_media: 'conditional',
  // A05: Instagram has no place message.
  send_location: 'no',
  // v2.3-b: an Instagram contact seldom has a phone number, let alone a consent for SMS.
  send_sms: 'no',
  send_buttons: 'yes',
  send_list: 'conditional',
  collect_input: 'yes',
  ask_media: 'yes',
  ask_location: 'no',
  ask_address: 'no',
  send_template: 'no',
  send_form: 'no',
  send_product: 'no',
  send_product_list: 'no',
  send_catalog: 'no',
  send_storefront_link: 'yes',
  payment_link: 'yes',
  // Batch 3 (B8): questions go as quick replies (at most 10, titles cut to 20 characters), the window re-checked per prompt.
  book_appointment: 'yes',
  // Stage 4: Conversions API events from Instagram flows. The step sends no message (needsMessagingWindow
  // already skips it) and queues the event for the contact's latest attributable click-to-Direct ad.
  conversion_event: 'yes',
  // Stage 2 (plan item 9): the AI step answers inside the 24-hour window.
  ai_reply: 'yes',
  condition: 'yes',
  set_tag: 'yes',
  set_attribute: 'yes',
  api_request: 'yes',
  connect_flow: 'yes',
  assign_agent: 'yes',
  // Stage 2 Instagram-only steps.
  ig_comment_reply: 'yes',
  ig_private_reply: 'yes',
  send_card: 'yes',
  send_gallery: 'yes',
  // Stage 5 logic steps: they send nothing themselves; a send after a smart delay re-checks the window.
  actions: 'yes',
  randomizer: 'yes',
  smart_delay: 'yes',
  google_sheets: 'yes',
  handoff: 'yes',
  end: 'yes',
};

/**
 * WhatsApp support per flow node. Every node that existed before Stage 2 runs
 * on WhatsApp (send_buttons is WhatsApp's reply-button message; its
 * Instagram-only `link_buttons` are for the validator to refuse). The
 * Instagram-only steps (comment reply, private reply, card, gallery) are 'no',
 * so a WhatsApp flow can never place or run them.
 */
export const WHATSAPP_NODE_SUPPORT: Record<FlowNodeType, NodeSupport> = {
  start: 'yes',
  send_message: 'yes',
  send_media: 'yes',
  send_location: 'yes',
  // v2.3-b: to the contact's own number, also outside the 24-hour window.
  send_sms: 'yes',
  send_buttons: 'yes',
  send_list: 'yes',
  collect_input: 'yes',
  ask_media: 'yes',
  ask_location: 'yes',
  ask_address: 'yes',
  send_template: 'yes',
  send_form: 'yes',
  send_product: 'yes',
  send_product_list: 'yes',
  send_catalog: 'yes',
  send_storefront_link: 'yes',
  payment_link: 'yes',
  book_appointment: 'yes',
  conversion_event: 'yes',
  ai_reply: 'yes',
  condition: 'yes',
  set_tag: 'yes',
  set_attribute: 'yes',
  api_request: 'yes',
  connect_flow: 'yes',
  assign_agent: 'yes',
  // Instagram-only: comment replies, private replies and generic-template cards.
  ig_comment_reply: 'no',
  ig_private_reply: 'no',
  send_card: 'no',
  send_gallery: 'no',
  // Stage 5 logic steps run on both channels.
  actions: 'yes',
  randomizer: 'yes',
  smart_delay: 'yes',
  google_sheets: 'yes',
  handoff: 'yes',
  end: 'yes',
};

/**
 * left-e: website chat support per flow node. The visitor is anonymous, so nothing here may write a phone
 * number or consent to a contact, start another flow or automation, call out, or send on WhatsApp.
 */
export const WEBCHAT_NODE_SUPPORT: Record<FlowNodeType, NodeSupport> = {
  start: 'yes',
  send_message: 'yes',
  send_media: 'conditional',
  send_buttons: 'conditional',
  collect_input: 'conditional',
  ai_reply: 'conditional',
  condition: 'yes',
  set_tag: 'yes',
  assign_agent: 'yes',
  handoff: 'yes',
  end: 'yes',
  send_list: 'no',
  send_location: 'no',
  send_sms: 'no',
  ask_media: 'no',
  ask_location: 'no',
  ask_address: 'no',
  send_template: 'no',
  send_form: 'no',
  send_product: 'no',
  send_product_list: 'no',
  send_catalog: 'no',
  send_storefront_link: 'no',
  payment_link: 'no',
  book_appointment: 'no',
  conversion_event: 'no',
  set_attribute: 'no',
  api_request: 'no',
  connect_flow: 'no',
  ig_comment_reply: 'no',
  ig_private_reply: 'no',
  send_card: 'no',
  send_gallery: 'no',
  actions: 'no',
  randomizer: 'no',
  smart_delay: 'no',
  google_sheets: 'no',
};

/**
 * v2.3-g: Facebook Messenger support per flow node. Templates, forms, shop, payment and booking steps each have their own WhatsApp or
 * Instagram send path. A list goes as quick replies, so it must fit them; a file must be of a type Messenger shows.
 */
export const MESSENGER_NODE_SUPPORT: Record<FlowNodeType, NodeSupport> = {
  start: 'yes',
  send_message: 'yes',
  send_buttons: 'yes',
  send_card: 'yes',
  send_gallery: 'yes',
  collect_input: 'yes',
  ask_media: 'yes',
  ai_reply: 'yes',
  condition: 'yes',
  set_tag: 'yes',
  set_attribute: 'yes',
  api_request: 'yes',
  connect_flow: 'yes',
  assign_agent: 'yes',
  actions: 'yes',
  randomizer: 'yes',
  smart_delay: 'yes',
  google_sheets: 'yes',
  handoff: 'yes',
  end: 'yes',
  send_media: 'conditional',
  send_list: 'conditional',
  send_template: 'no',
  send_form: 'no',
  send_product: 'no',
  send_product_list: 'no',
  send_catalog: 'no',
  send_storefront_link: 'no',
  payment_link: 'no',
  book_appointment: 'no',
  ask_location: 'no',
  ask_address: 'no',
  conversion_event: 'no',
  ig_comment_reply: 'no',
  ig_private_reply: 'no',
  // As on Instagram: no place message, and seldom a phone number.
  send_location: 'no',
  send_sms: 'no',
};

const NODE_SUPPORT: Record<ConversationChannel, Record<FlowNodeType, NodeSupport>> = {
  whatsapp: WHATSAPP_NODE_SUPPORT,
  instagram: INSTAGRAM_NODE_SUPPORT,
  webchat: WEBCHAT_NODE_SUPPORT,
  messenger: MESSENGER_NODE_SUPPORT,
};

/** The flow nodes a channel's builder offers ('conditional' ones too: their config decides at publish). */
export function flowNodesFor(channel: ConversationChannel, opts: FlowNodeOptions = {}): FlowNodeType[] {
  const support = NODE_SUPPORT[channel];
  return (Object.keys(support) as FlowNodeType[]).filter((node) => support[node] !== 'no' || isProductCard(node, channel, opts));
}

/** `productCards`: the switch of backlog 304, productCardsEnabled() on the server or the workspace's channel state in the browser. */
export interface FlowNodeOptions { productCards?: boolean }

/** Instagram takes send_product (as a card) only while that switch is on. It stays 'no' in the map, so a caller that does not pass the switch behaves as before. */
const isProductCard = (nodeType: FlowNodeType, channel: ConversationChannel, opts: FlowNodeOptions): boolean =>
  opts.productCards === true && channel === 'instagram' && nodeType === 'send_product';

export type NodeAvailability = { ok: true; warning?: 'text_over_limit' } | { ok: false; reason: 'unavailable_on_channel' };

/** send_media node types Instagram can carry (a document only as a PDF, audio only in a format it plays). */
const MEDIA_TYPES_ON_INSTAGRAM = new Set(['image', 'video', 'document', 'audio']);

/**
 * Audio files Instagram plays, by file extension: AAC, M4A, MP4 and WAV
 * (the composer's INSTAGRAM_AUDIO_MIME below). MP3, Ogg/Opus (the WhatsApp
 * voice note) and WebM are refused.
 */
export const INSTAGRAM_AUDIO_FILE = /\.(aac|m4a|mp4|wav)(?:$|[?#])/i;

/**
 * Audio files WhatsApp sends, by file extension: AAC, AMR, MP3, M4A/MP4 and
 * Ogg (Opus). Meta refuses WAV, WebM and bare .opus files at send time, which
 * would end the run as send_media_failed, so publish refuses them first.
 */
export const WHATSAPP_AUDIO_FILE = /\.(aac|amr|mp3|m4a|mp4|ogg)(?:$|[?#])/i;

/** left-e: files the website chat widget carries, by file extension (the send checks the stored type again). */
export const WEBCHAT_IMAGE_FILE = /\.(png|jpe?g|webp|gif)(?:$|[?#&])/i;
export const WEBCHAT_DOCUMENT_FILE = /\.pdf(?:$|[?#&])/i;

/** A send_media config's file name and URL, whichever are strings. */
const mediaNames = (config: Record<string, unknown>): string[] =>
  [config.filename, config.media_url].filter((v): v is string => typeof v === 'string');

const textOf = (config: Record<string, unknown>): string | null => {
  for (const key of ['text', 'body', 'message']) if (typeof config[key] === 'string') return config[key] as string;
  return null;
};

const filled = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

export type WebchatConfigProblem = 'media_type' | 'link_buttons' | 'save_phone' | 'on_success_actions' | 'ai_goals';

/** left-e: the setting of a supported step that a website chat cannot run or an anonymous visitor may not trigger; null when none. */
export function webchatConfigProblem(nodeType: FlowNodeType, config: Record<string, unknown>): WebchatConfigProblem | null {
  switch (nodeType) {
    case 'send_media': {
      const file = config.media_type === 'image' ? WEBCHAT_IMAGE_FILE : config.media_type === 'document' ? WEBCHAT_DOCUMENT_FILE : null;
      return file !== null && mediaNames(config).some((name) => file.test(name)) ? null : 'media_type';
    }
    case 'send_buttons':
      return filled(config.link_buttons) ? 'link_buttons' : null;
    case 'collect_input': {
      const saveTo = config.save_to as { target?: unknown; key?: unknown } | null | undefined;
      if (saveTo?.target === 'contact_field' && saveTo.key === 'phone') return 'save_phone';
      return filled(config.on_success_actions) ? 'on_success_actions' : null;
    }
    // Goals and saved tasks write what the visitor types to the contact (its phone too) and spend a second AI call per message.
    case 'ai_reply':
      return filled(config.goals) || (Array.isArray(config.tasks) && config.tasks.some((task) => Boolean((task as { save_to?: unknown } | null)?.save_to))) ? 'ai_goals' : null;
    default:
      return null;
  }
}

export type MessengerConfigProblem = 'media_type' | 'media_source' | 'list';

/** v2.3-g: the setting of a supported step that Messenger cannot carry; null when none. */
export function messengerConfigProblem(nodeType: FlowNodeType, config: Record<string, unknown>): MessengerConfigProblem | null {
  if (nodeType === 'send_media') {
    const kind = typeof config.media_type === 'string' && Object.hasOwn(MESSENGER_MEDIA_FILE, config.media_type) ? config.media_type as keyof typeof MESSENGER_MEDIA_FILE : null;
    if (kind === null) return 'media_type';
    // No file yet: publishing asks for one in its own words (validate.ts).
    if (typeof config.media_url !== 'string' || !config.media_url.trim()) return null;
    // Only a file of our own storage: the type and size of any other are not known, so the send refuses it.
    if (!config.media_url.startsWith('/api/media/object?')) return 'media_source';
    return mediaNames(config).some((name) => MESSENGER_MEDIA_FILE[kind].test(name)) ? null : 'media_type';
  }
  return nodeType === 'send_list' && !messengerQuickRepliesFit(listQuickReplies(config)) ? 'list' : null;
}

/** v2.3-g: the first text of a step that is longer than one Messenger message, by its field; null when all fit. */
export function messengerLongText(config: Record<string, unknown>): string | null {
  const tooLong = (value: unknown) => typeof value === 'string' && value.length > MESSENGER_LIMITS.textChars;
  const field = ['text', 'prompt_text', 'error_text', 'caption'].find((key) => tooLong(config[key]));
  if (field) return field;
  const alt = Array.isArray(config.alt_texts) ? config.alt_texts.findIndex(tooLong) : -1;
  return alt < 0 ? null : `alt_texts.${alt}`;
}

/**
 * Whether a node may run on a channel. For a conditional Instagram node the
 * config decides: media must be an image, a video, a PDF document or an
 * AAC/M4A/MP4/WAV audio file (the file name or URL shows which); a list must
 * fit Instagram quick replies. Text over 1000 bytes is a warning (variables
 * may shorten it), not a refusal; the send path refuses it. On WhatsApp only
 * an audio step is checked (WHATSAPP_AUDIO_FILE).
 */
export function nodeAvailableOn(nodeType: FlowNodeType, channel: ConversationChannel,
  config: Record<string, unknown> = {}, opts: FlowNodeOptions = {}): NodeAvailability {
  if (isProductCard(nodeType, channel, opts)) return { ok: true };
  if (channel === 'messenger') {
    if ((MESSENGER_NODE_SUPPORT[nodeType] ?? 'no') === 'no' || messengerConfigProblem(nodeType, config)) return { ok: false, reason: 'unavailable_on_channel' };
    return messengerLongText(config) ? { ok: true, warning: 'text_over_limit' } : { ok: true };
  }
  if (channel === 'webchat') {
    if ((WEBCHAT_NODE_SUPPORT[nodeType] ?? 'no') === 'no' || webchatConfigProblem(nodeType, config)) return { ok: false, reason: 'unavailable_on_channel' };
    const text = nodeType === 'collect_input' && typeof config.prompt_text === 'string' ? config.prompt_text : textOf(config);
    const texts = [text, ...(Array.isArray(config.alt_texts) ? config.alt_texts : [])];
    return texts.some((value) => typeof value === 'string' && value.length > WEBCHAT_MAX_TEXT) ? { ok: true, warning: 'text_over_limit' } : { ok: true };
  }
  if (channel === 'whatsapp') {
    if (WHATSAPP_NODE_SUPPORT[nodeType] === 'no') return { ok: false, reason: 'unavailable_on_channel' };
    // Stage 3 audio: only a format WhatsApp sends. The other media types are unchanged.
    if (nodeType === 'send_media' && config.media_type === 'audio' && !mediaNames(config).some((name) => WHATSAPP_AUDIO_FILE.test(name)))
      return { ok: false, reason: 'unavailable_on_channel' };
    return { ok: true };
  }
  const support = INSTAGRAM_NODE_SUPPORT[nodeType] ?? 'no';
  if (support === 'no') return { ok: false, reason: 'unavailable_on_channel' };
  if (nodeType === 'send_media') {
    const mediaType = typeof config.media_type === 'string' ? config.media_type : null;
    if (!mediaType || !MEDIA_TYPES_ON_INSTAGRAM.has(mediaType)) return { ok: false, reason: 'unavailable_on_channel' };
    const names = mediaNames(config);
    if (mediaType === 'document' && !names.some((name) => /\.pdf(?:$|[?#])/i.test(name)))
      return { ok: false, reason: 'unavailable_on_channel' };
    if (mediaType === 'audio' && !names.some((name) => INSTAGRAM_AUDIO_FILE.test(name)))
      return { ok: false, reason: 'unavailable_on_channel' };
  }
  if (nodeType === 'send_list' && !listFitsQuickReplies(config)) return { ok: false, reason: 'unavailable_on_channel' };
  const text = textOf(config);
  if (text && utf8Bytes(text) > INSTAGRAM_LIMITS.textBytes) return { ok: true, warning: 'text_over_limit' };
  return { ok: true };
}

/** A send_list node's rows as quick replies fit Instagram. */
export function listFitsQuickReplies(config: Record<string, unknown>): boolean {
  return quickRepliesFit(listQuickReplies(config));
}

function listQuickReplies(config: Record<string, unknown>): QuickReply[] {
  const sections = Array.isArray(config.sections) ? config.sections : [];
  const rows = sections.flatMap((section) => {
    const list = (section as { rows?: unknown })?.rows;
    return Array.isArray(list) ? list : [];
  }) as { reply_id?: unknown; title?: unknown }[];
  return rows.map((row) => ({
    title: typeof row?.title === 'string' ? row.title : '',
    payload: typeof row?.reply_id === 'string' ? row.reply_id : '',
  }));
}

type TriggerType = FlowTriggerConfig['trigger_type'];

/**
 * The channels each flow trigger runs on, in palette order. `satisfies`
 * makes this exhaustive at compile time: a trigger type added to
 * FlowTriggerConfig fails the build until it is placed here, and a key that is
 * not a trigger type fails too. A flow with scope 'any' must use a trigger
 * both channels offer. Stage 3 opens ad_click on Instagram (click-to-Direct
 * ads) and adds the Instagram Live comment and ref link triggers.
 */
const FLOW_TRIGGER_CHANNELS = {
  // left-e: the only two on website chat (first_inbound_message there is "New website chat" or "Pre-chat form sent").
  keyword: ['whatsapp', 'instagram', 'webchat', 'messenger'],
  first_inbound_message: ['whatsapp', 'instagram', 'webchat', 'messenger'],
  manual: ['whatsapp', 'instagram', 'messenger'],
  template_reply: ['whatsapp'],
  order_received: ['whatsapp'],
  ad_click: ['whatsapp', 'instagram'],
  default_reply: ['whatsapp', 'instagram', 'messenger'],
  ig_comment: ['instagram'],
  ig_story_reply: ['instagram'],
  ig_story_mention: ['instagram'],
  ig_live_comment: ['instagram'],
  ig_ref: ['instagram'],
  // Stage 4: only while INSTAGRAM_SHARE_TO_STORY_ENABLED is on (the picker hides it and the webhook path ignores it while off; this map is pure and a flag-off flow is stored but never fires).
  ig_share_to_story: ['instagram'],
  // v2.4-b: only while IG_SHARE_TRIGGER_ENABLED is on (hidden from the picker and ignored by the engine while off).
  ig_shared_post: ['instagram'],
  // The automation list's triggers: a new contact's first message, a tag added, a message after hours.
  contact_created: ['whatsapp', 'instagram', 'messenger'],
  tag_added: ['whatsapp', 'instagram'],
  outside_hours: ['whatsapp', 'instagram', 'messenger'],
  // Batch 5: the event feed's triggers start a run on the contact's WhatsApp conversation (src/lib/flows/event-start.ts).
  // Orders and payments also on Instagram while INSTAGRAM_ORDER_FLOWS_ENABLED is on (INSTAGRAM_ORDER_TRIGGERS below).
  order_created: ['whatsapp'],
  order_paid: ['whatsapp'],
  order_shipped: ['whatsapp'],
  order_delivered: ['whatsapp'],
  order_returned: ['whatsapp'],
  payment_received: ['whatsapp'],
  form_submitted: ['whatsapp'],
  deal_stage_changed: ['whatsapp'],
  cart_abandoned: ['whatsapp'],
  appointment_booked: ['whatsapp'],
  appointment_cancelled: ['whatsapp'],
  appointment_rescheduled: ['whatsapp'],
  appointment_completed: ['whatsapp'],
  appointment_no_show: ['whatsapp'],
  // Backlog 348: only while PAYMENT_EVENT_TRIGGERS_ENABLED is on (hidden from the pickers and refused by the APIs while off; this map is pure).
  payment_failed: ['whatsapp'],
  refund_completed: ['whatsapp'],
  // P3 row 10a (Rules into Flows): only while AUTOMATION_RULES_INTO_FLOWS_ENABLED is on (API create refuses and the
  // event path ignores them while off; this map is pure). Each starts an event run (src/lib/flows/contact-event-start.ts).
  tag_removed: ['whatsapp', 'instagram'],
  field_changed: ['whatsapp', 'instagram'],
  conversation_assigned: ['whatsapp', 'instagram'],
  // Business-initiated on a date, nearly always outside the messaging window: WhatsApp (a template) only.
  contact_date: ['whatsapp'],
  message_received: ['whatsapp', 'instagram', 'messenger'],
  button_reply: ['whatsapp', 'instagram', 'messenger'],
  // On Instagram only while INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED is on (checked at each occurrence, like the rules).
  schedule: ['whatsapp', 'instagram'],
} as const satisfies Record<TriggerType, readonly ConversationChannel[]>;

const triggersOn = (channel: ConversationChannel): readonly TriggerType[] =>
  (Object.keys(FLOW_TRIGGER_CHANNELS) as TriggerType[])
    .filter((trigger) => (FLOW_TRIGGER_CHANNELS[trigger] as readonly ConversationChannel[]).includes(channel));

/** The flow triggers each channel offers (derived from the exhaustive map above). */
export const FLOW_TRIGGERS_BY_CHANNEL: Record<ConversationChannel, readonly TriggerType[]> = {
  whatsapp: triggersOn('whatsapp'),
  instagram: triggersOn('instagram'),
  webchat: triggersOn('webchat'),
  messenger: triggersOn('messenger'),
};

export function flowTriggersFor(channel: ConversationChannel): readonly TriggerType[] {
  return FLOW_TRIGGERS_BY_CHANNEL[channel];
}

/**
 * Backlog 339: the order and payment triggers an Instagram flow also has while INSTAGRAM_ORDER_FLOWS_ENABLED is on. They
 * stay WhatsApp-only in the map above, so a caller that does not pass the switch behaves as before.
 */
const INSTAGRAM_ORDER_TRIGGERS: readonly TriggerType[] = ['order_created', 'order_paid', 'order_shipped', 'order_delivered', 'order_returned',
  'payment_received', 'payment_failed', 'refund_completed'];

export const isInstagramOrderTrigger = (triggerType: TriggerType): boolean => INSTAGRAM_ORDER_TRIGGERS.includes(triggerType);

/** `instagramOrders`: the switch, instagramOrderFlowsEnabled() on the server or the workspace's channel state in the browser. */
export interface FlowTriggerOptions { instagramOrders?: boolean }
/** Both switches, for the checks of a whole flow. */
export type FlowChannelOptions = FlowTriggerOptions & FlowNodeOptions;

export function triggerAvailableOn(triggerType: TriggerType, channel: ConversationChannel, opts: FlowTriggerOptions = {}): boolean {
  return FLOW_TRIGGERS_BY_CHANNEL[channel].includes(triggerType)
    || (opts.instagramOrders === true && channel === 'instagram' && isInstagramOrderTrigger(triggerType));
}

// Every automation trigger and step type, checked against the unions in
// src/types/index.ts: adding a type there fails the build until it is placed here.
const ALL_AUTOMATION_TRIGGERS = Object.keys({
  new_message_received: true,
  first_inbound_message: true,
  keyword_match: true,
  new_contact_created: true,
  conversation_assigned: true,
  tag_added: true,
  time_based: true,
  interactive_reply: true,
  ad_click: true,
  appointment_booked: true,
  appointment_cancelled: true,
  appointment_rescheduled: true,
  appointment_completed: true,
  appointment_no_show: true,
  order_created: true,
  order_paid: true,
  order_shipped: true,
  order_delivered: true,
  order_returned: true,
  payment_received: true,
  payment_failed: true,
  refund_completed: true,
  form_submitted: true,
  deal_stage_changed: true,
  cart_abandoned: true,
  tag_removed: true,
  field_changed: true,
} satisfies Record<AutomationTriggerType, true>) as AutomationTriggerType[];

const ALL_AUTOMATION_STEPS = Object.keys({
  send_message: true,
  send_buttons: true,
  send_list: true,
  send_template: true,
  add_tag: true,
  remove_tag: true,
  assign_conversation: true,
  update_contact_field: true,
  create_deal: true,
  wait: true,
  condition: true,
  send_webhook: true,
  close_conversation: true,
  notify_team: true,
  start_flow: true,
  move_deal_stage: true,
} satisfies Record<AutomationStepType, true>) as AutomationStepType[];

/** Instagram's automation triggers. Comment, story, live and ref events are flow triggers only. */
const INSTAGRAM_AUTOMATION_TRIGGERS: readonly AutomationTriggerType[] = ['new_message_received', 'first_inbound_message',
  'keyword_match', 'interactive_reply', 'new_contact_created', 'conversation_assigned', 'tag_added',
  // Stage 5 contact events.
  'tag_removed', 'field_changed'];

/**
 * The automation triggers each channel offers. Instagram has no appointment
 * triggers; `time_based` (Stage 5) only while INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED
 * is on, because every scheduled send must re-check the 24-hour window. Pure:
 * the flag is passed in (instagramScheduledAutomationsEnabled() on the server,
 * the page's prop in the browser); the constant below is the flag-off palette.
 */
export function automationTriggersFor(channel: Channel, opts: { instagramScheduled?: boolean } = {}): readonly AutomationTriggerType[] {
  if (channel === 'whatsapp') return ALL_AUTOMATION_TRIGGERS;
  return opts.instagramScheduled ? [...INSTAGRAM_AUTOMATION_TRIGGERS, 'time_based'] : INSTAGRAM_AUTOMATION_TRIGGERS;
}

export const AUTOMATION_TRIGGERS_BY_CHANNEL: Record<Channel, readonly AutomationTriggerType[]> = {
  whatsapp: ALL_AUTOMATION_TRIGGERS,
  instagram: INSTAGRAM_AUTOMATION_TRIGGERS,
};

/** Steps not available on Instagram: templates are WhatsApp-only and a list message does not fit quick replies. */
const NOT_ON_INSTAGRAM: ReadonlySet<AutomationStepType> = new Set<AutomationStepType>(['send_template', 'send_list']);

/** The automation steps each channel offers. */
export const AUTOMATION_STEPS_BY_CHANNEL: Record<Channel, readonly AutomationStepType[]> = {
  whatsapp: ALL_AUTOMATION_STEPS,
  instagram: ALL_AUTOMATION_STEPS.filter((step) => !NOT_ON_INSTAGRAM.has(step)),
};

export function automationStepsFor(channel: Channel): readonly AutomationStepType[] {
  return AUTOMATION_STEPS_BY_CHANNEL[channel];
}

export function automationTriggerAvailableOn(trigger: AutomationTriggerType, channel: Channel,
  opts: { instagramScheduled?: boolean } = {}): boolean {
  return automationTriggersFor(channel, opts).includes(trigger);
}

export function automationStepAvailableOn(step: AutomationStepType, channel: Channel): boolean {
  return AUTOMATION_STEPS_BY_CHANNEL[channel].includes(step);
}

/** Composer and send-path capabilities that Instagram lacks in Phase 11. */
export type ChannelCapability =
  | 'template'
  | 'form'
  | 'catalog'
  | 'product'
  | 'location_request'
  | 'address_request'
  | 'list'
  | 'reaction'
  | 'interactive'
  | 'media_type';

/** Audio Instagram plays: AAC/M4A/MP4 and WAV. Ogg/Opus (the WhatsApp voice note) and WebM are refused. */
const INSTAGRAM_AUDIO_MIME = new Set(['audio/aac', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/wav', 'audio/x-wav']);

/** Can the Instagram composer attach this file? png/jpeg <= 8 MB, aac/m4a/wav audio and video <= 25 MB, pdf <= 25 MB. */
export function instagramMediaAllowed(mimeType: string, bytes: number): { ok: true; type: 'image' | 'audio' | 'video' | 'file' } | { ok: false } {
  const mime = mimeType.toLowerCase().split(';')[0].trim();
  if (!Number.isFinite(bytes) || bytes <= 0) return { ok: false };
  if (mime === 'image/png' || mime === 'image/jpeg') return bytes <= INSTAGRAM_LIMITS.imageBytes ? { ok: true, type: 'image' } : { ok: false };
  if (mime.startsWith('audio/')) return INSTAGRAM_AUDIO_MIME.has(mime) && bytes <= INSTAGRAM_LIMITS.audioBytes ? { ok: true, type: 'audio' } : { ok: false };
  if (mime.startsWith('video/')) return bytes <= INSTAGRAM_LIMITS.videoBytes ? { ok: true, type: 'video' } : { ok: false };
  if (mime === 'application/pdf') return bytes <= INSTAGRAM_LIMITS.fileBytes ? { ok: true, type: 'file' } : { ok: false };
  return { ok: false };
}
