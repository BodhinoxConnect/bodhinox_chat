import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { chatBeingDeleted } from '@/lib/inbox/chat-delete-guard';
import { createAdminClient } from '@/lib/data/admin';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { LaneBusyError } from '@/lib/jobs/queue';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { startFlowsForEvent } from '@/lib/flows/event-start';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import { isWebhookEvent } from '@/lib/webhooks/events';
import { exitSequencesFor } from '@/lib/sequences/subscriptions';
import { marketingOptedOut } from '@/lib/contacts/send-suppression';
import { linkClosed, readLinkTx } from '@/lib/payments/link-reminders';
import { orderRef } from '@/lib/commerce/order-state';
import { isStoreOrderSource } from '@/lib/commerce/store-order';
import { externalOrdersEnabled } from '@/lib/integrations/external-orders';
import { callEventAllowed, callWebhookData } from '@/lib/whatsapp/calling/call-events';
import type { AutomationTriggerType } from '@/types';
import { getFeedEvent, isCallEvent, orderCreatedEvent, type CallEventRow, type DomainEventRow } from './store';
import { isPaymentSwitchEvent, paymentEventTriggersEnabled } from './payment-events-flag';
import { triggerForEvent } from './types';
import { paymentLinkPaidData, webhookDataForEvent } from './webhook-data';
import { eventVars } from './vars';

export { eventVars } from './vars';

/**
 * The 'events.dispatch' job: one per domain event, queued in the transaction that recorded it.
 *
 * Fans the event out to rules, flows and outbound webhooks. Each target runs once through an
 * outbound intent keyed by the event id (dispatchOnce), so a retried job never fires a rule,
 * starts a flow or queues a webhook twice; a target whose outcome was lost mid-way is left for
 * reconciliation (the "Needs review" list) instead of being repeated.
 *
 * An order of a connected store (Shopify, WooCommerce) starts no rule and no flow while EXTERNAL_ORDERS_ENABLED is off:
 * only its webhooks go out. While it is on, it starts those whose source filter names the store (eventFiltersMatch), and
 * every order event also carries the order's visible number ({{vars.event_order_number}}). An order first seen late starts no
 * outdated rule or flow, and "paid" waits for "created" of the same order (storeOrderStart); webhooks go out either way.
 * payment.failed and refund.completed do nothing at all while PAYMENT_EVENT_TRIGGERS_ENABLED is off: the job ends, so an
 * event recorded then never fires later. While it is on they start nothing for a contact who opted out,
 * and payment.failed nothing once its link is closed or its order is paid (read again before the rules and before the flows).
 * A WhatsApp call event only goes to outbound webhooks, and only while calling is on.
 */
export async function handleEventDispatchJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const eventId = typeof payload.eventId === 'string' ? payload.eventId : '';
  if (!/^[0-9a-f-]{36}$/i.test(eventId)) throw new Error('Invalid event dispatch payload');
  const loaded = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const event = await getFeedEvent(tx, accountId, eventId);
    if (!event) return null;
    if (isCallEvent(event)) return { call: event };
    if (isPaymentSwitchEvent(event.type) && !paymentEventTriggersEnabled()) return null;
    // Sequences set to "Exit when bought" stop for the buyer (idempotent, so a retried job is harmless).
    if (event.contact_id && (event.type === 'order.paid' || (event.type === 'order.created' && event.data.status === 'paid')))
      await exitSequencesFor(tx, { accountId, contactId: event.contact_id, reason: 'bought', at: event.occurred_at });
    const conversationId = await whatsappConversation(tx, accountId, event);
    // These two events and a store's orders write nothing into a WhatsApp chat that is about to be deleted.
    const chatLeaving = conversationId !== null && (isPaymentSwitchEvent(event.type) || isStoreOrderSource(event.data.source)) && await chatBeingDeleted(tx, accountId, conversationId);
    const orderNumber = externalOrdersEnabled() && event.subject_kind === 'order' ? await visibleOrderNumber(tx, accountId, event) : null;
    return {
      start: externalOrdersEnabled() ? await storeOrderStart(tx, accountId, event) : 'now' as const,
      event: orderNumber ? { ...event, data: { ...event.data, order_number: orderNumber } } : event, conversationId, chatLeaving,
      webhook: isWebhookEvent(event.type) ? await webhookDataForEvent(tx, event) : null,
      linkPaid: await paymentLinkPaidData(tx, event),
    };
  }, getWorkerPrisma());
  if (!loaded) return;
  if (loaded.call) return dispatchCallEvent(accountId, loaded.call);
  const { event, start, conversationId, chatLeaving, webhook, linkPaid } = loaded;
  const key = `domain-event:${event.id}`;

  const dormant = event.subject_kind === 'order' && isStoreOrderSource(event.data.source) && !externalOrdersEnabled();
  // A rule's free text still reaches a contact who opted out of marketing only; these two events, like every flow, start nothing for one.
  const optedOut = event.contact_id && isPaymentSwitchEvent(event.type) && await marketingOptedOut(accountId, event.contact_id);
  // Paid since the event was recorded: no "payment failed" message. The webhook still reports what happened.
  const stillFailed = async () => event.type !== 'payment.failed' || await withTenant({ accountId, role: 'owner' },
    async (tx) => !linkClosed(await readLinkTx(tx, accountId, event.subject_id), new Date()), getWorkerPrisma());
  if (event.contact_id && !dormant && !optedOut && start === 'now') {
    const contactId = event.contact_id;
    if (!chatLeaving && await stillFailed()) await dispatchOnce(accountId, `${key}:rules`, async () => ({
      matched: await runAutomationsForTrigger({
        accountId,
        // Event triggers send over WhatsApp, like the appointment triggers before them.
        channel: 'whatsapp',
        triggerType: triggerForEvent(event.type) as AutomationTriggerType,
        contactId,
        context: {
          ...(typeof event.data.service_id === 'string' ? { service_id: event.data.service_id } : {}),
          ...(conversationId ? { conversation_id: conversationId } : {}),
          event: { type: event.type, data: event.data },
          vars: eventVars(event),
        },
      }),
    }));
    if (await stillFailed()) await dispatchOnce(accountId, `${key}:flows`, async () => ({
      started: await startFlowsForEvent({ accountId, event, conversationId: chatLeaving ? null : conversationId, intentKey: `${key}:flows` }),
    }));
  }

  const db = createAdminClient({ accountId, role: 'owner' });
  if (webhook && isWebhookEvent(event.type)) {
    const name = event.type;
    await dispatchOnce(accountId, `${key}:webhook`, async () => {
      await dispatchWebhookEvent(db, accountId, name, webhook);
      return { queued: true };
    });
  }
  if (linkPaid) {
    await dispatchOnce(accountId, `${key}:payment_link.paid`, async () => {
      await dispatchWebhookEvent(db, accountId, 'payment_link.paid', linkPaid);
      return { queued: true };
    });
  }
  // Back in the queue shortly without using up an attempt; the webhook above is not sent again.
  if (start === 'wait') throw new LaneBusyError();
}

async function dispatchCallEvent(accountId: string, event: CallEventRow): Promise<void> {
  if (!callEventAllowed(event.type)) return;
  const data = callWebhookData(event);
  if (!data) return;
  const db = createAdminClient({ accountId, role: 'owner' });
  await dispatchOnce(accountId, `domain-event:${event.id}:webhook`, async () => {
    await dispatchWebhookEvent(db, accountId, event.type, data);
    return { queued: true };
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DAY_MS = 24 * 60 * 60_000;
// Not 'fulfilled': WooCommerce completes a paid order of digital goods at once, so a new order can arrive like that.
const SEEN_TOO_LATE = ['cancelled', 'partially_shipped', 'dispatched'];

/**
 * Whether a connected store's order event starts rules and flows. Every order is new to us once, also one placed long ago:
 *   - order.created is late when the order was already shipped or cancelled then, or placed more than a day before;
 *   - order.paid is late when it was paid more than a day before, or when the order was first seen already shipped (the same
 *     transaction recorded both; cash collected after shipping comes later and still counts);
 *   - a WooCommerce order first seen completed ('fulfilled') is not late by that, see SEEN_TOO_LATE;
 *   - order.paid waits while order.created of the same order is not done, so "received" always comes first.
 */
async function storeOrderStart(
  tx: Parameters<Parameters<typeof withTenant>[1]>[0], accountId: string, event: DomainEventRow,
): Promise<'now' | 'late' | 'wait'> {
  if (event.subject_kind !== 'order' || !isStoreOrderSource(event.data.source) || (event.type !== 'order.created' && event.type !== 'order.paid')) return 'now';
  const over = SEEN_TOO_LATE.includes(String(event.data.status));
  if (event.type === 'order.created' && over) return 'late';
  const [order] = await tx.$queryRaw<{ created_at: Date; paid_at: Date | null }[]>`
    SELECT created_at, paid_at FROM orders WHERE account_id=${accountId}::uuid AND id=${event.subject_id}::uuid`;
  const at = event.type === 'order.created' ? order?.created_at : order?.paid_at;
  if (at && event.occurred_at.getTime() - at.getTime() > DAY_MS) return 'late';
  if (event.type === 'order.created') return 'now';
  const created = await orderCreatedEvent(tx, accountId, event.subject_id);
  if (over && created?.occurred_at.getTime() === event.occurred_at.getTime()) return 'late';
  return created?.busy ? 'wait' : 'now';
}

/** The order's number as staff and the buyer see it, or null when the event names no order of this workspace. */
async function visibleOrderNumber(
  tx: Parameters<Parameters<typeof withTenant>[1]>[0], accountId: string, event: DomainEventRow,
): Promise<string | null> {
  const id = event.data.order_id;
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  const [order] = await tx.$queryRaw<{ id: string; source: string; external_id: string | null; external_number: string | null }[]>`
    SELECT id::text AS id, source, external_id, external_number FROM orders WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  return order ? orderRef(order) : null;
}

/** The event's own conversation when it names a WhatsApp one, else the contact's latest WhatsApp conversation. */
async function whatsappConversation(
  tx: Parameters<Parameters<typeof withTenant>[1]>[0], accountId: string, event: DomainEventRow,
): Promise<string | null> {
  if (!event.contact_id) return null;
  const named = typeof event.data.conversation_id === 'string' ? event.data.conversation_id : null;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM conversations
    WHERE account_id=${accountId}::uuid AND contact_id=${event.contact_id}::uuid AND channel='whatsapp'
    ORDER BY (id::text = ${named ?? ''}) DESC, updated_at DESC LIMIT 1`;
  return row?.id ?? null;
}
