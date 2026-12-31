import type { DomainEventRow } from '@/lib/events/store';
import { eventFiltersMatch } from '@/lib/events/trigger-filters';
import { triggerForEvent } from '@/lib/events/types';
import { eventVars } from '@/lib/events/vars';
import { isInstagramOrderTrigger, scopeIncludes } from '@/lib/channels/capabilities';
import { instagramAutomatedWindowOpen } from '@/lib/channels/sender';
import { MADE_IN_CHAT } from '@/lib/commerce/order-state';
import { instagramAutomationAllowed } from '@/lib/contacts/channel-consent';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { chatBeingDeleted } from '@/lib/inbox/chat-delete-guard';
import { instagramOrderFlowsEnabled } from './instagram-orders-flag';
import { runsNoAutomation } from '@/lib/webchat/channel-guard';
import { databaseAdmin } from './admin-client';
import { effectiveFlow, loadPublishedVersions, type EffectiveFlow } from './versions';
import { effectiveTriggers } from './flow-triggers';
import type { FlowRow } from './types';

/**
 * Starts every live flow whose triggers (primary or extra) listen on this domain event (the
 * event's trigger name, src/lib/events/types.ts triggerForEvent) and whose filters match its
 * data, for the event's contact on its WhatsApp conversation. Returns how many runs started.
 *
 * Backlog 339, only while INSTAGRAM_ORDER_FLOWS_ENABLED is on: an order or payment event that belongs to an Instagram chat
 * (instagramOrderChat) starts the matching Instagram flows there instead, when a message can be sent there now: the contact
 * is subscribed and the 24-hour window is open. Otherwise WhatsApp, as before. The channel is chosen once, before any start,
 * inside the caller's one intent per event, and never changes after it: a chat a person took over or a run already active
 * gets nothing on the other channel, and an admin's "Send again" keeps the channel of the first attempt (earlierChannel).
 *
 * Called once per event by the 'events.dispatch' job inside dispatchOnce. Each flow starts at
 * most once per event: a flow listening twice is tried once, and the start's inbound id is
 * `event:<event id>:<flow id>`, so a retried start finds the run it started (startFlowById
 * answers "conflict") instead of starting another. One run per conversation still holds: while
 * a run is active, a later match answers "conflict" and does not start.
 *
 * Like a tag start this is business-initiated: no conversation, a blocked contact or one who
 * sent STOP gets no flow. Live flows only, matched on their published version.
 */
export async function startFlowsForEvent(input: {
  accountId: string; event: DomainEventRow; conversationId: string | null;
  /** The dispatchOnce key this call runs under. */
  intentKey: string;
}): Promise<number> {
  const { accountId, event, conversationId, intentKey } = input;
  if (!event.contact_id) return 0;
  const trigger = triggerForEvent(event.type);
  const earlier = isInstagramOrderTrigger(trigger) ? await earlierChannel(accountId, intentKey) : null;
  const instagramChat = isInstagramOrderTrigger(trigger) && instagramOrderFlowsEnabled() && earlier !== 'whatsapp'
    ? await instagramOrderChat(accountId, event.contact_id, event.data) : null;
  if (!conversationId && !instagramChat) return 0;
  const db = databaseAdmin();
  const [conversation, contact] = await Promise.all([
    conversationId
      ? db.from('conversations').select('id, channel, whatsapp_config_id').eq('account_id', accountId)
        .eq('id', conversationId).eq('contact_id', event.contact_id).maybeSingle()
      : { data: null, error: null },
    db.from('contacts').select('id, blocked_at, opted_out_at').eq('account_id', accountId).eq('id', event.contact_id).maybeSingle(),
  ]);
  if (conversation.error || contact.error) throw new Error('Event flow ownership lookup failed');
  const row = conversation.data as { id: string; channel?: string | null; whatsapp_config_id?: string | null } | null;
  const person = contact.data as { blocked_at?: string | null; opted_out_at?: string | null } | null;
  const whatsappChat = row && row.channel !== 'instagram' && !runsNoAutomation(row.channel) ? row : null;
  if ((!whatsappChat && !instagramChat) || !person || person.blocked_at || person.opted_out_at) return 0;

  const active = await db.from('flows').select('*').eq('account_id', accountId).eq('status', 'active')
    .order('created_at', { ascending: true });
  if (active.error) throw new Error('Event flow lookup failed');
  const live = ((active.data ?? []) as FlowRow[]).filter((f) => f.account_id === accountId && f.status === 'active' && f.published_version_id);
  if (!live.length) return 0;
  const versions = await loadPublishedVersions(accountId, live.map((f) => f.published_version_id as string));
  // Loaded on use: the engine imports the event feed's neighbours through the tag writer.
  const { flowListensOnConversation, startFlowById } = await import('./engine');
  const target = { channel: 'whatsapp' as const, whatsappConfigId: whatsappChat?.whatsapp_config_id ?? null };
  const matching = (listens: (flow: EffectiveFlow) => boolean) => live.flatMap((f) => {
    const version = versions.get(f.published_version_id as string);
    if (!version || version.flow_id !== f.id) return [];
    const flow = effectiveFlow(f, version);
    if (!listens(flow)) return [];
    // Each flow once, however many of its triggers match.
    return effectiveTriggers(flow).some((t) => t.trigger_type === trigger && eventFiltersMatch(trigger, t.config, event.data))
      ? [flow] : [];
  });
  const onInstagram = instagramChat ? matching((flow) => scopeIncludes(flow.channel_scope, 'instagram')) : [];
  const useInstagram = instagramChat !== null && onInstagram.length > 0 && await instagramSendable(accountId, event.contact_id, instagramChat);
  if (earlier === 'instagram' && !useInstagram) return 0;
  if (useInstagram) await recordInstagramChoice(accountId, intentKey);
  const matches = useInstagram ? onInstagram : whatsappChat ? matching((flow) => flowListensOnConversation(flow, target)) : [];
  const chatId = useInstagram ? instagramChat : whatsappChat?.id;
  if (!chatId) return 0;

  const vars = eventVars(event);
  let started = 0;
  for (const flow of matches) {
    const result = await startFlowById({
      accountId,
      userId: flow.user_id,
      contactId: event.contact_id,
      conversationId: chatId,
      flowId: flow.id,
      entryLimit: true,
      // A synthetic start event: no customer text.
      message: { kind: 'text', text: '', meta_message_id: `event:${event.id}:${flow.id}` },
      vars,
    });
    if (result.outcome === 'started') started += 1;
  }
  return started;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Instagram chat an order or payment event belongs to: for a payment event the chat its payment link was sent in, else
 * the chat of the order. Read now, not from the event: a chat deleted since is null. Null (WhatsApp) also for a chat of
 * another contact, one whose Instagram account cannot send (disconnected, or its login expired), and a manual order that was
 * not made in a chat: its stored chat is only the customer's latest one (MADE_IN_CHAT).
 */
async function instagramOrderChat(accountId: string, contactId: string, data: DomainEventRow['data']): Promise<string | null> {
  const id = (value: unknown) => (typeof value === 'string' && UUID.test(value) ? value : null);
  const orderId = id(data.order_id), linkId = id(data.payment_link_id);
  if (!orderId && !linkId) return null;
  const [chat] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`
    SELECT v.id::text AS id FROM conversations v
    JOIN instagram_accounts a ON a.account_id=v.account_id AND a.id=v.instagram_account_id AND a.status='active'
    WHERE v.account_id=${accountId}::uuid AND v.contact_id=${contactId}::uuid AND v.channel='instagram' AND v.id=COALESCE(
      (SELECT l.conversation_id FROM payment_links l WHERE l.account_id=${accountId}::uuid AND l.id=${linkId}::uuid),
      (SELECT o.conversation_id FROM orders o WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid))
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid AND o.source='manual'
        AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.account_id=o.account_id AND e.order_id=o.id
          AND e.kind='manual_created' AND e.detail=${MADE_IN_CHAT}))`, getWorkerPrisma());
  return chat?.id ?? null;
}

/** Whether an automated message may go to this Instagram chat now: never into one that is about to be deleted. */
async function instagramSendable(accountId: string, contactId: string, conversationId: string): Promise<boolean> {
  return await instagramAutomationAllowed(accountId, contactId)
    && await withTenant({ accountId, role: 'owner' }, async (tx) => await instagramAutomatedWindowOpen(tx, accountId, conversationId)
      && !(await chatBeingDeleted(tx, accountId, conversationId)), getWorkerPrisma());
}

/** Notes on this event's own intent, before anything starts, that Instagram was chosen. Overwritten once the starts are done. */
async function recordInstagramChoice(accountId: string, intentKey: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE outbound_intents
    SET result='{"channel":"instagram"}'::jsonb, updated_at=now()
    WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey}`} AND status='dispatching'`, getWorkerPrisma());
}

/**
 * The channel of an earlier attempt an admin cleared for another send (needs-review/review.ts keeps that intent as
 * `<key>#reviewed:<id>`), or null when there was none. One without a note chose WhatsApp or started nothing.
 */
async function earlierChannel(accountId: string, intentKey: string): Promise<'instagram' | 'whatsapp' | null> {
  const retired = `${accountId}:${intentKey}#reviewed:`;
  // ~>=~ and ~<~ read the text_pattern_ops index; ';' is the character after ':'.
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ channel: string | null }[]>`
    SELECT result->>'channel' AS channel FROM outbound_intents WHERE account_id=${accountId}::uuid
      AND idempotency_key ~>=~ ${retired} AND idempotency_key ~<~ ${`${retired.slice(0, -1)};`}`, getWorkerPrisma());
  return rows.length === 0 ? null : rows.some((row) => row.channel === 'instagram') ? 'instagram' : 'whatsapp';
}
