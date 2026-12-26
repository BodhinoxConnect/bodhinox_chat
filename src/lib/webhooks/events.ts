// ============================================================
// Outbound webhook event vocabulary — pure, no I/O.
//
// An endpoint subscribes to one or more of these. Adding an event is
// one entry here plus a `dispatchWebhookEvent` call at the source of
// the event (the DB stores subscriptions as a free `text[]`, so no
// migration is needed — same model as API scopes).
// ============================================================

import { CALL_EVENT_TYPES, isVoiceEventType, VOICE_EVENT_TYPES, type VoiceEventType } from '@/lib/events/types';
import { voiceAgentEnabled, voiceCaptureEnabled } from '@/lib/voice/flag';

export const WEBHOOK_EVENTS = [
  'message.received', // an inbound message landed (WhatsApp, or Instagram / website chat for endpoints that opted in)
  'message.status_updated', // a sent message advanced (sent/delivered/read)
  'conversation.created', // a new conversation was opened for a contact
  'broadcast.completed', // a broadcast finished (no recipient left pending)
  'template.status_updated', // Meta approved/rejected/paused a template
  'flow.completed', // a chatbot flow run reached its end, with collected vars
  'order.created', // a store order was recorded (src/lib/webhooks/commerce-events.ts)
  'order.paid', // a store order was paid
  'payment_link.paid', // a payment link sent from Bodhinox was paid
  'whatsapp_pay.paid', // a WhatsApp Pay request was paid inside the chat (lib/payments/settle.ts)
  'appointment.booked', // an appointment was confirmed (src/lib/webhooks/appointment-events.ts)
  'appointment.cancelled', // an appointment was cancelled
  'appointment.rescheduled', // an appointment moved to a new time
  'appointment.completed', // staff marked an appointment completed
  'appointment.no_show', // staff marked an appointment as a no-show
  // The event feed (src/lib/events): delivered by the events.dispatch job.
  'order.shipped', // an order (or its first parcel) was dispatched
  'order.delivered', // an order was delivered
  'order.returned', // a returned parcel was received back
  'payment.received', // a customer payment was captured (link, checkout or recorded offline)
  'form.submitted', // a WhatsApp form was answered (ids only, never the answers)
  'deal.stage_changed', // a deal moved to another stage
  'cart.abandoned', // a shop cart was left without checking out
  // WhatsApp calls (v2.0-g): recorded by database triggers, delivered by events.dispatch while calling is on.
  'call.ringing', // a WhatsApp call started ringing (inbound) or dialing (outbound)
  'call.answered', // a WhatsApp call was answered
  'call.ended', // a WhatsApp call ended, was rejected or failed
  'call.missed', // a WhatsApp call was not answered
  'call.permission_updated', // a contact's permission to be called changed
  'call.recording_ready', // the recording of a call can be played in the app
  'call.transcript_ready', // a recorded call was written out (ids only, never the text)
  // AI phone calls (ca2-e): recorded once a call has ended and is confirmed, delivered by events.dispatch while AI calling is on.
  'voice_call.completed', // an AI phone call was answered and has ended
  'voice_call.missed', // an AI phone call ended without an answer
  'voice_field.proposed', // a contact field heard in an AI phone call waits for staff (ids and codes only, never the value)
  // CRM changes (v1.2-c): queued by row triggers, delivered by webhooks.record_event while WEBHOOK_CRM_EVENTS_ENABLED is on.
  'contact.created', // a contact was created
  'contact.updated', // a contact's name, phone, email or company changed (at most one event per contact every 10 seconds)
  'contact.tag_added', // a tag was added to a contact
  'contact.tag_removed', // a tag was removed from a contact
  'conversation.assigned', // a conversation was assigned to a team member
  'conversation.closed', // a conversation was closed
  'deal.created', // a deal was created
  // Customer tickets (v2.2-e): queued with the change, delivered by tickets.event while CUSTOMER_TICKETS_ENABLED is on.
  'ticket.created', // a customer ticket was created (ids only)
  'ticket.status_changed', // a customer ticket changed status (ids only)
  // v3.2-d: queued in the comment's own transaction (comment-event.ts), only while WEBHOOK_SOURCE_ENABLED is on.
  'instagram.comment_received', // a comment was left on a connected Instagram account's post, ad or Live
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** The call events, shown in Settings only while calling is on. */
export const CALL_WEBHOOK_EVENTS: readonly WebhookEvent[] = CALL_EVENT_TYPES;

/** The events of AI phone calls (ca2-e), selectable only while their switch is on (voiceWebhookEventOn). */
export const VOICE_WEBHOOK_EVENTS: readonly WebhookEvent[] = VOICE_EVENT_TYPES;

/** Server only (web and worker): whether this event may be subscribed to and is sent. */
export function voiceWebhookEventOn(event: VoiceEventType, env: Record<string, string | undefined> = process.env): boolean {
  return event === 'voice_field.proposed' ? voiceCaptureEnabled(env) : voiceAgentEnabled(env);
}

/** The CRM events (v1.2-c), selectable only while WEBHOOK_CRM_EVENTS_ENABLED is on. */
export const CRM_WEBHOOK_EVENTS = [
  'contact.created',
  'contact.updated',
  'contact.tag_added',
  'contact.tag_removed',
  'conversation.assigned',
  'conversation.closed',
  'deal.created',
] as const satisfies readonly WebhookEvent[];
export type CrmWebhookEvent = (typeof CRM_WEBHOOK_EVENTS)[number];

export function isCrmWebhookEvent(value: unknown): value is CrmWebhookEvent {
  return typeof value === 'string' && (CRM_WEBHOOK_EVENTS as readonly string[]).includes(value);
}

/** The customer ticket events (v2.2-e), selectable only while CUSTOMER_TICKETS_ENABLED is on. */
export const TICKET_WEBHOOK_EVENTS = ['ticket.created', 'ticket.status_changed'] as const satisfies readonly WebhookEvent[];

export function isTicketWebhookEvent(value: unknown): value is (typeof TICKET_WEBHOOK_EVENTS)[number] {
  return typeof value === 'string' && (TICKET_WEBHOOK_EVENTS as readonly string[]).includes(value);
}

/** Server only (web and worker), off unless exactly "true". The browser reads it from GET /api/account/webhooks. */
export function webhookCrmEventsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.WEBHOOK_CRM_EVENTS_ENABLED ?? '').trim() === 'true';
}

/** v3.2-d: selectable only while WEBHOOK_SOURCE_ENABLED is on. */
export const SOURCE_WEBHOOK_EVENTS = ['instagram.comment_received'] as const satisfies readonly WebhookEvent[];

export function isSourceWebhookEvent(value: unknown): value is (typeof SOURCE_WEBHOOK_EVENTS)[number] {
  return typeof value === 'string' && (SOURCE_WEBHOOK_EVENTS as readonly string[]).includes(value);
}

/** Server only (web and worker), off unless exactly "true": the comment event, and `source` on webhooks and API conversations. */
export function webhookSourceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.WEBHOOK_SOURCE_ENABLED ?? '').trim() === 'true';
}

/** Human-readable descriptions (surfaced in docs / a future UI). */
export const WEBHOOK_EVENT_DESCRIPTIONS: Record<WebhookEvent, string> = {
  'message.received': 'An inbound message was received from a contact',
  'message.status_updated':
    'A message you sent changed delivery status (sent/delivered/read/failed)',
  'conversation.created': 'A new conversation was opened',
  'broadcast.completed': 'A broadcast finished sending, with its delivery counts',
  'template.status_updated': 'Meta changed a template status (approved, rejected, paused)',
  'flow.completed': 'A chatbot flow run finished, with the answers it collected',
  'order.created': 'A store order was received (Shopify, WooCommerce or a WhatsApp cart)',
  'order.paid': 'A store order was paid',
  'payment_link.paid': 'A payment link sent from Bodhinox was paid in full',
  'whatsapp_pay.paid': 'A payment request sent in a WhatsApp chat was paid',
  'appointment.booked': 'An appointment was booked and confirmed',
  'appointment.cancelled': 'An appointment was cancelled',
  'appointment.rescheduled': 'An appointment was moved to a new time',
  'appointment.completed': 'An appointment was marked completed',
  'appointment.no_show': 'An appointment was marked as a no-show',
  'order.shipped': 'An order was dispatched',
  'order.delivered': 'An order was delivered',
  'order.returned': 'A returned order was received back',
  'payment.received': 'A customer payment was received',
  'form.submitted': 'A WhatsApp form was submitted (ids only, never the answers)',
  'deal.stage_changed': 'A deal moved to another stage',
  'cart.abandoned': 'A shop cart was abandoned before checkout',
  'call.ringing': 'A WhatsApp call started ringing, or a call to a customer started dialing',
  'call.answered': 'A WhatsApp call was answered',
  'call.ended': 'A WhatsApp call ended, was declined or failed',
  'call.missed': 'A WhatsApp call was missed',
  'call.permission_updated': "A contact's permission to be called changed",
  'call.recording_ready': 'The recording of a WhatsApp call is ready to play in Bodhinox',
  'call.transcript_ready': 'A recorded WhatsApp call was written out in Bodhinox (ids only, never the text)',
  'voice_call.completed': 'An AI phone call was answered and has ended',
  'voice_call.missed': 'An AI phone call was missed',
  'voice_field.proposed': 'A contact field heard in an AI phone call waits for approval (ids and codes only, never the value)',
  'contact.created': 'A contact was created',
  'contact.updated': "A contact's name, phone, email or company changed (at most one event per contact every 10 seconds)",
  'contact.tag_added': 'A tag was added to a contact',
  'contact.tag_removed': 'A tag was removed from a contact',
  'conversation.assigned': 'A conversation was assigned to a team member',
  'conversation.closed': 'A conversation was closed',
  'deal.created': 'A deal was created',
  'ticket.created': 'A customer ticket was created (ids only, never its text)',
  'ticket.status_changed': 'A customer ticket changed status (ids only, never its text)',
  'instagram.comment_received': 'A comment was left on one of your Instagram posts or ads (sent only to endpoints that receive Instagram)',
};

/** Type-narrow an unknown value into a valid `WebhookEvent`. */
export function isWebhookEvent(value: unknown): value is WebhookEvent {
  return (
    typeof value === 'string' &&
    (WEBHOOK_EVENTS as readonly string[]).includes(value)
  );
}

/**
 * Validate + de-duplicate a caller-supplied event list. Returns the
 * cleaned list, or `null` if any entry is unknown (callers turn that
 * into a 400). An empty list is rejected as `null` too — an endpoint
 * subscribed to nothing is almost certainly a mistake. The CRM events
 * count as known only with `crmEvents` (WEBHOOK_CRM_EVENTS_ENABLED), those
 * of AI phone calls while their switch is on or with `voiceEvents`.
 */
export function normalizeEvents(input: unknown, options: { crmEvents?: boolean; voiceEvents?: boolean } = {}): WebhookEvent[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const out: WebhookEvent[] = [];
  for (const entry of input) {
    if (!isWebhookEvent(entry)) return null;
    if (!options.crmEvents && isCrmWebhookEvent(entry)) return null;
    if (!options.voiceEvents && isVoiceEventType(entry) && !voiceWebhookEventOn(entry)) return null;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

// ------------------------------------------------------------
// Channels (Stage 2). An endpoint lists the channels whose events it
// receives (webhook_endpoints.channels, default {whatsapp}), so an
// existing endpoint never receives Instagram events it did not opt into.
// ------------------------------------------------------------

/** The channels an endpoint can opt into, WhatsApp first. */
export const WEBHOOK_CHANNELS = ['whatsapp', 'instagram'] as const;
/**
 * Website chat (v1.2-w2): selectable only while WEBCHAT_ENABLED is on, so it is
 * kept out of WEBHOOK_CHANNELS; a stored 'webchat' still reads back.
 */
export const WEBCHAT_WEBHOOK_CHANNEL = 'webchat' as const;
export type WebhookChannel = (typeof WEBHOOK_CHANNELS)[number] | typeof WEBCHAT_WEBHOOK_CHANNEL;
const ALL_CHANNELS: readonly WebhookChannel[] = [...WEBHOOK_CHANNELS, WEBCHAT_WEBHOOK_CHANNEL];

/**
 * Which channel an event belongs to:
 * - `conversation`: the channel of the conversation it is about (the caller
 *   passes it, or delivery reads it from `data.conversation_id`);
 * - `whatsapp`: a WhatsApp-only event (campaigns, templates);
 * - `instagram`: an Instagram-only event (comments);
 * - `workspace`: not tied to a channel (orders, payments, appointments);
 *   every subscribed endpoint receives it, whatever its channels.
 */
export type WebhookEventScope = 'conversation' | 'whatsapp' | 'instagram' | 'workspace';

export const WEBHOOK_EVENT_SCOPE: Record<WebhookEvent, WebhookEventScope> = {
  'message.received': 'conversation',
  'message.status_updated': 'conversation',
  'conversation.created': 'conversation',
  'broadcast.completed': 'whatsapp',
  'template.status_updated': 'whatsapp',
  'flow.completed': 'conversation',
  'order.created': 'workspace',
  'order.paid': 'workspace',
  'payment_link.paid': 'workspace',
  'whatsapp_pay.paid': 'workspace',
  'appointment.booked': 'workspace',
  'appointment.cancelled': 'workspace',
  'appointment.rescheduled': 'workspace',
  'appointment.completed': 'workspace',
  'appointment.no_show': 'workspace',
  'order.shipped': 'workspace',
  'order.delivered': 'workspace',
  'order.returned': 'workspace',
  'payment.received': 'workspace',
  'form.submitted': 'workspace',
  'deal.stage_changed': 'workspace',
  'cart.abandoned': 'workspace',
  'call.ringing': 'whatsapp',
  'call.answered': 'whatsapp',
  'call.ended': 'whatsapp',
  'call.missed': 'whatsapp',
  'call.permission_updated': 'whatsapp',
  'call.recording_ready': 'whatsapp',
  'call.transcript_ready': 'whatsapp',
  'voice_call.completed': 'workspace',
  'voice_call.missed': 'workspace',
  'voice_field.proposed': 'workspace',
  'contact.created': 'workspace',
  'contact.updated': 'workspace',
  'contact.tag_added': 'workspace',
  'contact.tag_removed': 'workspace',
  'conversation.assigned': 'conversation',
  'conversation.closed': 'conversation',
  'deal.created': 'workspace',
  'ticket.created': 'workspace',
  'ticket.status_changed': 'workspace',
  'instagram.comment_received': 'instagram',
};

export function isWebhookChannel(value: unknown): value is WebhookChannel {
  return typeof value === 'string' && (ALL_CHANNELS as readonly string[]).includes(value);
}

/**
 * Validate + de-duplicate a caller-supplied channel list, in canonical
 * order (whatsapp, instagram, webchat). Returns null for anything that is
 * not a non-empty array of known channels (callers turn that into a 400).
 * 'webchat' counts as known only when `allowWebchat` (the website chat switch).
 */
export function normalizeWebhookChannels(input: unknown, allowWebchat = false): WebhookChannel[] | null {
  if (!Array.isArray(input) || input.length === 0 || !input.every(isWebhookChannel)) return null;
  if (!allowWebchat && input.includes(WEBCHAT_WEBHOOK_CHANNEL)) return null;
  return ALL_CHANNELS.filter((channel) => input.includes(channel));
}

/** An endpoint row's channels; a missing value reads as the column default. */
export function endpointChannels(value: unknown): WebhookChannel[] {
  return Array.isArray(value) ? value.filter(isWebhookChannel) : ['whatsapp'];
}
