// One fake payload per outbound webhook event (v1.2-e), for GET /api/v1/webhooks/samples/{event}. Server only.
//
// Every value is made up and fixed; nothing is read from the database. Each `data` comes from the builder real deliveries
// use wherever there is one, so the shapes cannot drift; the others copy the dispatch site named beside them.
import type { AppointmentRow } from '@/lib/appointments/types';
import type { ApiContact } from '@/lib/api/v1/contacts';
import { contactArchiveEnabled, contactToolsEnabled } from '@/lib/contacts/tools-flag';
import type { CallEventType } from '@/lib/events/types';
import { ticketWebhookData, type TicketWebhookRow } from '@/lib/customer-tickets/webhook-events';
import { callWebhookData } from '@/lib/whatsapp/calling/call-events';
import { appointmentWebhookData } from './appointment-events';
import { orderWebhookData, paymentLinkWebhookData } from './commerce-events';
import { commentWebhookData } from './comment-event';
import { buildWebhookEnvelope } from './deliver';
import { WEBHOOK_EVENT_SCOPE, webhookSourceEnabled, type WebhookEvent } from './events';
import { buildContactData, buildContactTagData, buildConversationData, buildDealData } from './record-event';
import type { WebhookSource } from './source';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const AT = '2027-01-01T00:00:00.000Z';
const NAME = 'Asha Example';
const PHONE = '+15550100000';
const CONTACT = id(1), CONVERSATION = id(2), USER = id(3), NUMBER = id(4), ORDER = id(5), FLOW = id(6), PAYMENT_LINK = id(7),
  APPOINTMENT = id(8), CALL = id(9), DEAL = id(10), PIPELINE = id(11), STAGE = id(12), TAG = id(13);

/** The fields every event of the feed carries (lib/events/webhook-data.ts). */
const feed = { contact_id: CONTACT, occurred_at: AT };

const contact: ApiContact = {
  id: CONTACT, phone: PHONE, name: NAME, email: 'asha@example.com', company: 'Example Store', avatar_url: null,
  tags: [{ id: TAG, name: 'VIP', color: '#3b82f6' }], created_at: AT, updated_at: AT,
};

const order = (status: string, fromStatus?: string) => ({
  ...orderWebhookData({
    orderId: ORDER, source: 'whatsapp_cart', status, totalMinor: 49_900, currency: 'INR', itemCount: 2, contactId: CONTACT,
    conversationId: CONVERSATION, customerName: NAME, customerPhone: PHONE, occurredAt: new Date(AT),
  }),
  ...(fromStatus ? { from_status: fromStatus } : {}),
});

function appointment(status: AppointmentRow['status'], version: number, previousStartAt?: Date): Record<string, unknown> {
  const start = new Date('2027-01-05T05:30:00.000Z');
  return { ...appointmentWebhookData({
    id: APPOINTMENT, contact_id: CONTACT, service_id: id(14), staff_id: id(15), location_id: id(16), start_at: start,
    end_at: new Date(start.getTime() + 30 * 60_000), timezone: 'Asia/Kolkata', local_date: '2027-01-05', status, version,
    source: 'public', source_ref: null, booking_page_id: null, hold_expires_at: null, hold_code: null, confirmed_at: null,
    price_minor: 50_000, currency: 'INR', meeting_url: null, service_name: 'Consultation', token_epoch: 0,
    cancel_reason: status === 'cancelled' ? 'customer' : null, outcome_note: null, feedback_score: null, created_by: null,
    created_at: new Date(AT), updated_at: new Date(AT),
  }, { previousStartAt }) };
}

const callEvent = (type: CallEventType, data: Record<string, string | number | boolean | null>) =>
  callWebhookData({ type, contact_id: CONTACT, data, occurred_at: new Date(AT) })!;

const call = (type: CallEventType, status: string, more: Record<string, string | number> = {}) => callEvent(type, {
  call_id: CALL, direction: 'inbound', status, number_id: NUMBER, conversation_id: CONVERSATION, started_at: AT, ...more,
});
const answered = { answered_by_user_id: USER, answered_at: '2027-01-01T00:00:05.000Z' };

const conversation = { id: CONVERSATION, contact_id: CONTACT, channel: 'whatsapp', assigned_agent_id: USER };

const ticket: TicketWebhookRow = {
  id: id(29), number: 12, status: 'open', priority: 'high', contact_id: CONTACT, conversation_id: CONVERSATION, assigned_to: USER, team_id: null,
  due_at: new Date('2027-01-03T12:00:00.000Z'), created_at: new Date(AT), solved_at: null,
};

export const WEBHOOK_SAMPLE_DATA: Record<WebhookEvent, Record<string, unknown>> = {
  // whatsapp/inbound-actions.ts
  'message.received': {
    conversation_id: CONVERSATION, contact_id: CONTACT, whatsapp_message_id: 'wamid.SAMPLE', content_type: 'text',
    content_text: 'Hello, this is a sample message',
  },
  'message.status_updated': { whatsapp_message_id: 'wamid.SAMPLE', conversation_id: CONVERSATION, status: 'delivered' },
  'conversation.created': { conversation_id: CONVERSATION, contact_id: CONTACT },
  // whatsapp/broadcast-core.ts
  'broadcast.completed': {
    broadcast_id: id(17), name: 'Sample campaign', status: 'sent', total_recipients: 10, sent: 9, delivered: 8, read: 5, replied: 2, failed: 1,
  },
  // whatsapp/template-webhook.ts
  'template.status_updated': { template_id: id(18), name: 'sample_template', language: 'en_US', status: 'APPROVED', rejection_reason: null },
  // flows/engine/control.ts
  'flow.completed': {
    flow_run_id: id(19), flow_id: FLOW, contact_id: CONTACT, conversation_id: CONVERSATION, vars: { name: NAME }, end_reason: 'end_node',
  },
  'order.created': order('new'),
  'order.paid': order('paid', 'awaiting_payment'),
  'payment_link.paid': paymentLinkWebhookData({
    paymentLinkId: PAYMENT_LINK, referenceId: 'SAMPLE-1', providerLinkId: 'plink_SAMPLE', amountMinor: 49_900, amountPaidMinor: 49_900,
    currency: 'INR', orderId: ORDER, contactId: CONTACT, conversationId: CONVERSATION, paidAt: new Date(AT),
  }),
  // payments/settle.ts
  'whatsapp_pay.paid': {
    whatsapp_pay_request_id: id(20), reference_id: 'wp_SAMPLE', amount_minor: 49_900, currency: 'INR', order_id: ORDER,
    appointment_id: null, contact_id: CONTACT, conversation_id: CONVERSATION, paid_at: AT,
  },
  'appointment.booked': appointment('confirmed', 1),
  'appointment.cancelled': appointment('cancelled', 2),
  'appointment.rescheduled': appointment('confirmed', 2, new Date('2027-01-04T05:30:00.000Z')),
  'appointment.completed': appointment('completed', 2),
  'appointment.no_show': appointment('no_show', 2),
  'order.shipped': order('dispatched', 'paid'),
  'order.delivered': order('fulfilled', 'dispatched'),
  // The rest of the feed: the fields the triggers of 20261205000000_domain_events store.
  'order.returned': { order_id: ORDER, return_id: id(21), ...feed },
  'payment.received': {
    payment_id: id(22), order_id: ORDER, payment_link_id: PAYMENT_LINK, appointment_id: null, amount_minor: 49_900, currency: 'INR',
    source: 'razorpay', method: 'upi', ...feed,
  },
  'payment.failed': {
    payment_link_id: PAYMENT_LINK, order_id: ORDER, appointment_id: null, conversation_id: CONVERSATION, amount_minor: 49_900, currency: 'INR',
    source: 'razorpay', ...feed,
  },
  'refund.completed': {
    refund_id: id(32), payment_id: id(22), order_id: ORDER, payment_link_id: PAYMENT_LINK, appointment_id: null, amount_minor: 10_000, currency: 'INR',
    source: 'bodhinox', ...feed,
  },
  'form.submitted': { form_id: id(23), response_id: id(24), conversation_id: CONVERSATION, ...feed },
  'deal.stage_changed': {
    deal_id: DEAL, pipeline_id: PIPELINE, from_stage_id: id(25), to_stage_id: STAGE, stage_name: 'Qualified', value: 1200.5, currency: 'INR', ...feed,
  },
  // commerce/cart-followup-jobs.ts
  'cart.abandoned': { session_id: id(26), item_count: 2, conversation_id: CONVERSATION, ...feed },
  'call.ringing': call('call.ringing', 'ringing'),
  'call.answered': call('call.answered', 'accepted', answered),
  'call.ended': call('call.ended', 'completed', { ...answered, ended_at: '2027-01-01T00:02:05.000Z', duration_seconds: 120 }),
  'call.missed': call('call.missed', 'missed', { ended_at: '2027-01-01T00:00:30.000Z' }),
  'call.permission_updated': callEvent('call.permission_updated', {
    permission_id: id(27), number_id: NUMBER, status: 'granted', is_permanent: false, expires_at: '2027-01-08T00:00:00.000Z', source: 'user_action',
  }),
  'call.recording_ready': callEvent('call.recording_ready', { call_id: CALL, recording_id: id(28), duration_seconds: 118, partial: false }),
  'call.transcript_ready': callEvent('call.transcript_ready', { call_id: CALL, recording_id: id(28), duration_seconds: 118, language: 'en' }),
  'contact.created': buildContactData(contact),
  'contact.updated': buildContactData(contact),
  'contact.tag_added': buildContactTagData(contact, TAG, 'VIP'),
  'contact.tag_removed': buildContactTagData({ ...contact, tags: [] }, TAG, 'VIP'),
  'conversation.assigned': buildConversationData('conversation.assigned', { ...conversation, status: 'open', resolved_at: null }, USER),
  'conversation.closed': buildConversationData('conversation.closed', { ...conversation, status: 'closed', resolved_at: AT }, null),
  'deal.created': buildDealData({
    id: DEAL, pipeline_id: PIPELINE, stage_id: STAGE, contact_id: CONTACT, conversation_id: CONVERSATION, title: 'Sample deal', value: 1200.5,
    currency: 'INR', status: 'open', assigned_to: USER, created_at: AT,
  }, 'New'),
  'ticket.created': ticketWebhookData(ticket),
  'ticket.status_changed': ticketWebhookData({ ...ticket, status: 'solved', solved_at: new Date('2027-01-02T09:30:00.000Z') }, { previousStatus: 'open' }),
  'instagram.comment_received': commentWebhookData({ instagramAccountId: id(30) }, {
    commentId: '17900000000000001', mediaId: '17900000000000002', parentCommentId: null, fromIgsid: '17840000000000003', live: false, text: 'Sample comment',
  }),
};

/** v3.2-d: added to these two while WEBHOOK_SOURCE_ENABLED is on, as real deliveries do (source.ts). */
const SAMPLE_SOURCE: WebhookSource = { ad_id: '120200000000000001', ad_name: 'Sample ad', product_id: 'SKU-SAMPLE-1', chat_link_id: id(31) };
/** A07: added to the contact of the contact.* events while CONTACT_TOOLS_ENABLED is on, as real deliveries do (serializeContacts). */
const SAMPLE_USERNAMES = { wa_username: 'asha.sample', instagram_usernames: ['asha_sample'] } satisfies Partial<ApiContact>;
const sampleData = (event: WebhookEvent) => {
  const data = WEBHOOK_SAMPLE_DATA[event];
  if (webhookSourceEnabled() && (event === 'message.received' || event === 'conversation.created')) return { ...data, source: SAMPLE_SOURCE };
  if ((contactToolsEnabled() || contactArchiveEnabled()) && event.startsWith('contact.'))
    return { ...data, contact: { ...(data.contact as ApiContact), ...(contactArchiveEnabled() ? { archived_at: null } : {}), ...(contactToolsEnabled() ? SAMPLE_USERNAMES : {}) } };
  return data;
};
const sampleChannel = (event: WebhookEvent) => {
  const scope = WEBHOOK_EVENT_SCOPE[event];
  return scope === 'workspace' ? null : scope === 'instagram' ? 'instagram' : 'whatsapp';
};

/** The whole delivery body for an event, as an endpoint of this workspace would receive it (WhatsApp, except the comment event). */
export const buildSampleEnvelope = (event: WebhookEvent, accountId: string) => buildWebhookEnvelope({
  id: id(0), event, occurredAt: AT, accountId, channel: sampleChannel(event), data: sampleData(event),
});
