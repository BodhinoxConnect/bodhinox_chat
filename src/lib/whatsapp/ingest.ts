import { getWorkerPrisma } from "@/lib/db/prisma";
import { withTenant, type TenantTransaction } from "@/lib/db/tenant";
import { NotDispatchedError, UncertainDispatchError } from "@/lib/jobs/dispatch";
import { LONG_RETRY_ATTEMPTS } from "@/lib/jobs/retry";
import { conversationLaneKey } from "@/lib/jobs/lanes";
import { formSummaryText, recordFormResponse, type FormAnswers } from "@/lib/whatsapp/forms/responses";
import { notifyFormAnswerTx } from "@/lib/whatsapp/forms/alerts";
import type { InboundFormPayload } from "@/lib/whatsapp/inbound-structured";
import { randomUUID } from "node:crypto";
import { orderContentText, type InboundOrder, type OrderMessagePayload } from "@/lib/commerce/order-format";
import { recordWhatsAppOrder, withProductNames } from "@/lib/commerce/orders";
import { notifyAssignedMessage } from "@/lib/notifications/emit";
import { recordReferralTx, toAdReferralSummary, type AdReferral, type AdReferralSummary } from "@/lib/meta-ads/referrals";
import { queueConversionEventTx } from "@/lib/meta-ads/capi";
import { exitSequencesFor } from "@/lib/sequences/subscriptions";
import { bringBackContact, holdContact } from "@/lib/contacts/archive";
import { haltCampaigns, haltReasonForCode, HELD_BUSINESS_DROPPED_CODE } from "@/lib/whatsapp/send-refusals";
import { heldDrop } from "@/lib/broadcasts/held-messages";
import { latePriceRefusal } from "@/lib/broadcasts/price-refusals";
import { campaignFailureTagEnabled } from "@/lib/broadcasts/failure-tag-flag";
import { syncFailedTag } from "@/lib/broadcasts/failed-tags";
import { sendFallbackEnabled } from "@/lib/fallback/flag";
import { spamProtectionEnabled, type SpamRule } from "@/lib/inbox/spam/config";
import { whatsappExtrasEnabled } from "@/lib/inbox/whatsapp-extras";
import { inboxRulesEnabled } from "@/lib/inbox/resolve-flags";
import { isContactCards } from "@/lib/whatsapp/contact-cards";
import { statusPricing, type MetaStatusPricing } from "@/lib/whatsapp/status-pricing";
import { inboxReportsEnabled } from "@/lib/analytics/inbox-reports-config";
import { Prisma } from "@prisma/client";

export interface IngestInboundInput {
  accountId: string; userId: string; contactId: string; conversationId: string;
  metaMessageId: string; contentType: string; contentText: string | null;
  mediaUrl: string | null; mediaType: string | null; interactiveReplyId: string | null;
  /** Structured location or address-form reply (messages.interactive_payload). */
  interactivePayload?: Record<string, unknown> | null;
  replyToMessageId: string | null; createdAt: Date;
  /** A04: it answers a message of ours, also when that one is not stored here (replyToMessageId is null then). */
  answers?: boolean;
  /** Meta id of the message this one replies to (a broadcast template, say). */
  contextMetaId?: string | null;
  /** A quick-reply button tap on a template message (Meta's 'button' type). */
  templateQuickReply?: boolean;
  /** A submitted WhatsApp form; stored with the message and summarised as its text. */
  formReply?: { flowToken: string | null; answers: FormAnswers };
  /** A WhatsApp cart; the order commits with the message (once per message id). */
  order?: InboundOrder;
  wasContactCreated: boolean; wasConversationCreated: boolean;
  /** The number (whatsapp_config.id) the message arrived on; replies go out from it. */
  whatsappConfigId?: string | null;
  /** The click-to-WhatsApp ad or post referral (parsed and bounded); stored with the message. */
  referral?: AdReferral | null;
  /** v3.0-h: Meta's product_retailer_id from context.referred_product (already bounded); stored with the message. */
  referredProductRetailerId?: string | null;
}
export interface MessageActionsPayload {
  kind: "message"; messageId: string; accountId: string; userId: string;
  contactId: string; conversationId: string; metaMessageId: string;
  contentType: string; contentText: string | null; interactiveReplyId: string | null;
  /** v2.3-f: a Messenger message. Read only when its chat is gone: the job then stops instead of taking the WhatsApp path. */
  channel?: "messenger";
  /** Absent on jobs queued before it existed. */
  contextMetaId?: string;
  /** A template quick-reply tap (its label and payload are checked for an opt-out). Absent otherwise. */
  templateQuickReply?: true;
  /** The number the message arrived on. Absent on jobs queued before multi-number. */
  whatsappConfigId?: string;
  wasContactCreated: boolean; wasConversationCreated: boolean; isFirstInboundMessage: boolean;
  /**
   * The stored ad referral (never the click id). Carried here because the
   * actions job reads through the data client, which cannot read ad_referrals.
   * Absent on jobs queued before it existed and on messages without a referral.
   */
  adReferral?: AdReferralSummary;
  /** spam-a: the chat was in Spam when this message arrived, so "Not spam" before the job runs does not replay it. */
  spam?: true;
  /** A02: contact cards. contentText is null (the names are only in the message): no keyword, flow, automation, away message or AI answers them. */
  contactCard?: true;
  /** A06: a tap on a quick reply the AI wrote (Instagram stores it as text): no typed word while keyword replies are off. */
  aiButtonTap?: true;
  /** A04, set only while INBOX_RULES_ENABLED is on. A rule keeps the chat closed: like spam, only a stop or start word is still handled. */
  ignored?: true;
  /** A04: an Instagram message without words of a kind the workspace keeps quiet; flows and automations still run. */
  quiet?: true;
  /** A04: the message opened its chat (new or closed before), so label rules without words count. */
  opened?: true;
}
export interface StatusActionsPayload {
  kind: "status"; messageId: string; accountId: string; conversationId: string;
  metaMessageId: string; status: string;
}
export type InboundActionsPayload = MessageActionsPayload | StatusActionsPayload;

export type IngestInboundResult = { messageId: string; inserted: boolean; isFirstInboundMessage: boolean };

/** Message identity, unread state and follow-up work commit together. */
export async function ingestInboundMessage(input: IngestInboundInput): Promise<IngestInboundResult> {
  const result = await withTenant({ accountId: input.accountId, userId: input.userId, role: "owner" },
    tx => ingestInboundMessageTx(tx, input), getWorkerPrisma());
  // order.created is recorded in the event feed by the orders trigger, in the order's own
  // transaction, and delivered by the events.dispatch job (src/lib/events/dispatch.ts).
  return result;
}

/**
 * The body of ingestInboundMessage, on a caller's tenant transaction (worker client, owner role), so
 * a channel that creates its contact and conversation first (website chat) commits all of it at once.
 */
export async function ingestInboundMessageTx(tx: TenantTransaction, input: IngestInboundInput): Promise<IngestInboundResult> {
  await holdContact(tx, input.accountId, input.contactId);
  const conversation = await tx.$queryRaw<{ id: string; channel: string; status: string; spam_at: Date | null; spam_cleared_at: Date | null; assigned_agent_id: string | null }[]>`SELECT
    id,channel,status,spam_at,spam_cleared_at,assigned_agent_id FROM conversations
    WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid AND contact_id=${input.contactId}::uuid FOR UPDATE`;
  if (!conversation.length) throw new Error("Inbound conversation is unavailable");
  const first = await tx.$queryRaw<{ is_first: boolean }[]>`SELECT NOT EXISTS(SELECT 1 FROM messages
    WHERE account_id=${input.accountId}::uuid AND conversation_id=${input.conversationId}::uuid AND sender_type='customer') AS is_first`;
  if (input.formReply) {
    // The response row commits with the message, so a redelivery stores neither twice.
    const recorded = await recordFormResponse(tx, { accountId: input.accountId, contactId: input.contactId,
      conversationId: input.conversationId, messageId: input.metaMessageId, ...input.formReply });
    const form: InboundFormPayload = { form_id: recorded.formId, form_name: recorded.formName, answers: input.formReply.answers,
      trusted: recorded.trusted, flow_run_id: recorded.flowRunId, node_key: recorded.nodeKey };
    input = { ...input, contentText: formSummaryText(recorded.formName, recorded.definition, input.formReply.answers),
      interactivePayload: { form } };
  }
  let order: OrderMessagePayload | null = null;
  if (input.order) {
    order = { order_id: randomUUID(), ...(await withProductNames(tx, input.accountId, input.order)) };
    input = { ...input, contentText: orderContentText(order), interactivePayload: { order } };
  }
  // A04: a new or closed chat this message does not open (an inbox rule, or a quiet kind of Instagram message).
  const rulesOn = inboxRulesEnabled();
  const silenced = rulesOn ? await silence(tx, input, conversation[0]) : null;
  if (silenced === "quiet") {
    const payload = input.interactivePayload ?? {};
    input = { ...input, interactivePayload: { ...payload, ig: { ...(payload.ig as Record<string, unknown> | undefined), quiet: true } } };
  }
  const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,
    content_text,media_url,media_type,message_id,status,created_at,reply_to_message_id,interactive_reply_id,interactive_payload,
    referred_product_retailer_id)
    VALUES(${input.accountId}::uuid,${input.conversationId}::uuid,'customer',${input.contentType},${input.contentText},
      ${input.mediaUrl},${input.mediaType},${input.metaMessageId},'delivered',${input.createdAt},${input.replyToMessageId}::uuid,${input.interactiveReplyId},
      ${input.interactivePayload ? JSON.stringify(input.interactivePayload) : null}::jsonb,
      ${input.referredProductRetailerId ?? null})
    ON CONFLICT(conversation_id,message_id) DO NOTHING RETURNING id`;
  if (!inserted.length) {
    const existing = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM messages WHERE account_id=${input.accountId}::uuid
      AND conversation_id=${input.conversationId}::uuid AND message_id=${input.metaMessageId}`;
    if (!existing.length) throw new Error("Inbound message identity could not be resolved");
    return { messageId: existing[0].id, inserted: false, isFirstInboundMessage: false };
  }
  if (order) await recordWhatsAppOrder(tx, { accountId: input.accountId, orderId: order.order_id, metaMessageId: input.metaMessageId,
    contactId: input.contactId, conversationId: input.conversationId, whatsappConfigId: input.whatsappConfigId ?? null, order });
  // Pure DB work under a savepoint; never throws, so a bad referral cannot drop the message.
  // A redelivery returned above, and ON CONFLICT makes the insert idempotent as well.
  const referralId = input.referral ? await recordReferralTx(tx, { accountId: input.accountId, contactId: input.contactId,
    conversationId: input.conversationId, messageId: inserted[0].id, waMessageId: input.metaMessageId,
    whatsappConfigId: input.whatsappConfigId ?? null, referral: input.referral }) : null;
  if (input.formReply) {
    // A no-op unless Meta ads, CAPI and automatic lead events are on. The WhatsApp message id is the submission's key.
    await queueConversionEventTx(tx, { accountId: input.accountId, eventName: "LeadSubmitted", source: "form",
      sourceId: input.metaMessageId, contactId: input.contactId });
  }
  // spam-a (WhatsApp only): the chat is in Spam already, or this message breaks one of the workspace's rules.
  const spamOn = spamProtectionEnabled() && conversation[0].channel === "whatsapp";
  const spamRule = spamOn ? await spamRuleFor(tx, input, conversation[0]) : null;
  const spam = spamOn && (conversation[0].spam_at !== null || spamRule !== null);
  const contactCard = isContactCards(input.interactivePayload);
  const payload: MessageActionsPayload = {
    kind: "message", messageId: inserted[0].id, accountId: input.accountId, userId: input.userId,
    contactId: input.contactId, conversationId: input.conversationId, metaMessageId: input.metaMessageId,
    contentType: input.contentType, contentText: contactCard ? null : input.contentText, interactiveReplyId: input.interactiveReplyId,
    ...(conversation[0].channel === "messenger" ? { channel: "messenger" as const } : {}),
    ...(input.contextMetaId ? { contextMetaId: input.contextMetaId } : {}),
    ...(input.templateQuickReply ? { templateQuickReply: true as const } : {}),
    ...(input.whatsappConfigId ? { whatsappConfigId: input.whatsappConfigId } : {}),
    ...(referralId && input.referral ? { adReferral: toAdReferralSummary(referralId, input.referral) } : {}),
    wasContactCreated: input.wasContactCreated, wasConversationCreated: input.wasConversationCreated,
    isFirstInboundMessage: first[0].is_first,
    ...(spam ? { spam: true as const } : {}),
    ...(contactCard ? { contactCard: true as const } : {}),
    ...((input.interactivePayload?.ig as { ai_quick_reply?: unknown } | undefined)?.ai_quick_reply === true ? { aiButtonTap: true as const } : {}),
    ...(silenced ? { [silenced]: true as const } : {}),
    ...(rulesOn && !spam && !silenced && (first[0].is_first || conversation[0].status === "closed") ? { opened: true as const } : {}),
  };
  // A spam chat keeps the message but asks for nobody: no unread count, a closed one stays closed, no alert below.
  if (spam) await tx.$executeRaw`UPDATE conversations SET unread_count=0,
    last_message_text=${input.contentText || `[${input.contentType}]`},last_message_at=NOW(),
    spam_at=COALESCE(spam_at,NOW()),spam_reason=COALESCE(spam_reason,${spamRule}),updated_at=NOW()
    WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid`;
  // A04: the chat stays closed. An ignored one is archived again as well; a quiet one keeps its place and count.
  else if (silenced) await tx.$executeRaw`UPDATE conversations SET unread_count=CASE WHEN ${silenced === "ignored"} THEN 0 ELSE unread_count END,
    archived_at=CASE WHEN ${silenced === "ignored"} THEN GREATEST(NOW(),resolved_at) ELSE archived_at END,
    last_message_text=${input.contentText || `[${input.contentType}]`},last_message_at=NOW(),updated_at=NOW()
    WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid`;
  else await tx.$executeRaw`UPDATE conversations SET unread_count=COALESCE(unread_count,0)+1,
    last_message_text=${input.contentText || `[${input.contentType}]`},last_message_at=NOW(),
    status=CASE WHEN status='closed' THEN 'open' ELSE status END,updated_at=NOW()
    WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid`;
  // A07 (152): an archived contact comes back with its message, on every channel and with the switch off too.
  if (!spam && silenced !== "ignored") await bringBackContact(tx, input.accountId, input.contactId);
  // Sequences set to "Exit when replied" stop with the message (WhatsApp and Instagram both land here).
  await exitSequencesFor(tx, { accountId: input.accountId, contactId: input.contactId, reason: "replied", at: input.createdAt });
  // Keyed by conversation: the worker runs one conversation's actions one at a time, oldest first.
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts,lane_key)
    VALUES('inbound.actions',${input.accountId}::uuid,${JSON.stringify(payload)}::jsonb,${`inbound:${inserted[0].id}`},${LONG_RETRY_ATTEMPTS},${conversationLaneKey(input.conversationId)})
    ON CONFLICT(dedupe_key) DO NOTHING`;
  // The assignee's "new message" alert commits with the message (debounced per conversation).
  if (!spam && !silenced) await notifyAssignedMessage(tx, { accountId: input.accountId, conversationId: input.conversationId,
    contactId: input.contactId, messageId: inserted[0].id });
  // Backlog 186: "a form was filled in" or a low rating, once: a redelivery returned above.
  if (input.formReply && !spam && !silenced) await notifyFormAnswerTx(tx, input);
  return { messageId: inserted[0].id, inserted: true, isFirstInboundMessage: payload.isFirstInboundMessage };
}

/** A04: whether the message leaves its chat closed (inbox-rules.ts). A new chat is closed here, before its first message. A failed check opens the chat, as always. */
async function silence(tx: TenantTransaction, input: IngestInboundInput,
  chat: { status: string; channel: string; assigned_agent_id: string | null; spam_at: Date | null }): Promise<"ignored" | "quiet" | null> {
  await tx.$executeRaw`SAVEPOINT inbox_rules`;
  try {
    const { silenceFor, closeNewChat } = await import("@/lib/inbox/inbox-rules");
    const silenced = await silenceFor(tx, input, chat);
    if (silenced && chat.status !== "closed") await closeNewChat(tx, input);
    await tx.$executeRaw`RELEASE SAVEPOINT inbox_rules`;
    return silenced;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT inbox_rules`;
    console.error("[inbox] rule_check_failed", { accountId: input.accountId, category: error instanceof Error ? error.name : "Error", code: (error as { code?: string } | null)?.code });
    return null;
  }
}

/**
 * The spam rule a new message breaks, or null (spam-a). Only text a person typed, in the last day (an imported history
 * never counts), in a chat nobody has: never one a person took out of Spam, and never a button, form, cart, contact card or ad reply.
 */
async function spamRuleFor(tx: TenantTransaction, input: IngestInboundInput,
  chat: { spam_at: Date | null; spam_cleared_at: Date | null; assigned_agent_id: string | null }): Promise<SpamRule | null> {
  if (chat.spam_at || chat.spam_cleared_at || chat.assigned_agent_id) return null;
  if (!input.contentText || input.interactiveReplyId || input.templateQuickReply || input.formReply || input.order || input.referral || isContactCards(input.interactivePayload)) return null;
  if (Date.now() - input.createdAt.getTime() > 86_400_000) return null;
  const { detectSpamTx } = await import("@/lib/inbox/spam/detect");
  return detectSpamTx(tx, { accountId: input.accountId, contactId: input.contactId,
    conversationId: input.conversationId, text: input.contentText });
}

export interface ProviderStatus {
  id: string; status: string; timestamp: string;
  /** Meta's reference shows the code as text too ("132015"). */
  errors?: Array<{ code: number | string; title: string; error_data?: { details?: string } }>;
  /** Meta's pricing object (per-message pricing): `{ billable, pricing_model, type, category }`. */
  pricing?: MetaStatusPricing;
  /** Meta sets type 'payment' on WhatsApp Pay status entries (captured, pending, failed). */
  type?: string;
}

/** A callback can beat the sender's local commit; the durable receipt must retry. */
export class StatusAwaitingPersistenceError extends Error {
  constructor() {
    super("Provider status awaits local outbound persistence");
    this.name = "StatusAwaitingPersistenceError";
  }
}

/**
 * How long a status for an unknown wamid is retried. The sender commits the
 * wamid moments after Meta accepts the send (the provider call times out at
 * 15 s), so a callback older than this belongs to a send that never stores a
 * row (a campaign test send, say) and is dropped instead of failing the whole
 * whatsapp.webhook job with its sibling statuses. Kept below the job's retry
 * span (2+4+8+16 s across its default 5 attempts) so a retry reaches it.
 */
export const STATUS_PERSISTENCE_GRACE_MS = 20_000;

/** Predicates are evaluated on the locked current row, so reordered concurrent events cannot regress status. */
export async function applyProviderStatus(accountId: string, event: ProviderStatus, now: Date = new Date()): Promise<void> {
  // A payment status (WhatsApp Pay) is a payment event about the order_details
  // message, not its delivery: its 'failed' must never mark the bubble failed.
  if (event.type === 'payment') return;
  // A02 (226): "played" is the first play of a voice message. It counts as read everywhere (no status column takes the
  // word) and also fills played_at. Off: ignored, as before.
  const played = event.status === "played" && whatsappExtrasEnabled();
  const status = played ? "read" : event.status;
  if (!["sent", "delivered", "read", "failed"].includes(status)) return;
  const when = new Date(Number(event.timestamp) * 1000);
  if (!Number.isFinite(when.getTime())) throw new Error("Invalid provider status timestamp");
  // A future timestamp (clock skew) counts as fresh.
  const stale = now.getTime() - when.getTime() > STATUS_PERSISTENCE_GRACE_MS;
  const failure = status === "failed" ? event.errors?.[0] : undefined;
  const parsed = failure?.code == null || failure.code === "" ? NaN : Number(failure.code);
  const code = Number.isSafeInteger(parsed) ? parsed : undefined;
  await withTenant({ accountId, role: "owner" }, async tx => {
    const presence=await tx.$queryRaw<{exists:boolean;held:boolean}[]>`SELECT (
      EXISTS(SELECT 1 FROM messages WHERE account_id=${accountId}::uuid AND message_id=${event.id}) OR
      EXISTS(SELECT 1 FROM broadcast_recipients WHERE account_id=${accountId}::uuid AND whatsapp_message_id=${event.id})
    ) AS exists, EXISTS(SELECT 1 FROM broadcast_recipients WHERE account_id=${accountId}::uuid AND whatsapp_message_id=${event.id}
      AND held_at IS NOT NULL) AS held`;
    if(!presence[0]?.exists) {
      // Nothing local to update and no row will appear: a no-op, never an endless retry.
      if (stale) return;
      throw new StatusAwaitingPersistenceError();
    }
    // Each delivery step keeps the first time Meta reported it, whatever order the events arrive in.
    if (status !== "failed") {
      await tx.$executeRaw`UPDATE messages SET
        sent_at=CASE WHEN ${status}='sent' THEN COALESCE(sent_at,${when}) ELSE sent_at END,
        delivered_at=CASE WHEN ${status}='delivered' THEN COALESCE(delivered_at,${when}) ELSE delivered_at END,
        read_at=CASE WHEN ${status}='read' THEN COALESCE(read_at,${when}) ELSE read_at END,
        played_at=CASE WHEN ${played} THEN COALESCE(played_at,${when}) ELSE played_at END
        WHERE account_id=${accountId}::uuid AND message_id=${event.id}`;
    }
    // Meta's pricing for the message, from the first status that shows it reached the customer
    // (delivered, or read when that arrived first); a later status never overwrites it.
    const pricing = status === "delivered" || status === "read" ? statusPricing(event.pricing) : null;
    if (pricing) {
      await tx.$executeRaw`UPDATE messages SET pricing_category=${pricing.category},pricing_type=${pricing.type},pricing_billable=${pricing.billable}${
          pricing.subtype && inboxReportsEnabled() ? Prisma.sql`,pricing_subtype=${pricing.subtype}` : Prisma.empty}
        WHERE account_id=${accountId}::uuid AND message_id=${event.id} AND pricing_category IS NULL`;
    }
    const updated = await tx.$queryRaw<{ id: string; conversation_id: string }[]>`UPDATE messages SET status=${status},
      error_code=CASE WHEN ${status}='failed' THEN ${code ?? null}::int ELSE error_code END,
      error_title=CASE WHEN ${status}='failed' THEN ${failure?.title ?? null} ELSE error_title END,
      error_details=CASE WHEN ${status}='failed' THEN ${failure?.error_data?.details ?? null} ELSE error_details END
      WHERE account_id=${accountId}::uuid AND message_id=${event.id} AND
        ((${status}='failed' AND status IN ('sending','sent')) OR
        (${status}<>'failed' AND array_position(ARRAY['sending','sent','delivered','read'],${status})
          > array_position(ARRAY['sending','sent','delivered','read'],status)))
      RETURNING id,conversation_id`;
    // Backlog 95: Meta's answer about a maximum price, for this person or for everyone; null with its switch off.
    const price = status === "failed" ? await latePriceRefusal(tx, accountId, event.id, code) : null;
    // Backlog 70 b: only a message that is still held counts as dropped; 135000 also has a general meaning. The UPDATE reads
    // that from the locked row: the sender can save the mark after the question above. A held person who wrote
    // to us meanwhile reads "replied", but never got the message either.
    const drop = status === "failed" ? heldDrop(code) : null;
    const stored = price ? price.code : code ?? null;
    const reason = price ? price.message : failure ? `[${failure.code}] ${failure.title}${failure.error_data?.details ? `: ${failure.error_data.details}` : ""}` : null;
    const recipients = await tx.$queryRaw<{ id: string; error_code: number | null }[]>`UPDATE broadcast_recipients SET status=${status},
      sent_at=CASE WHEN ${status}='sent' THEN ${when} ELSE sent_at END,
      delivered_at=CASE WHEN ${status}='delivered' THEN ${when} ELSE delivered_at END,
      read_at=CASE WHEN ${status}='read' THEN ${when} ELSE read_at END,
      error_message=CASE WHEN ${status}='failed' THEN CASE WHEN held_at IS NULL THEN ${reason} ELSE ${drop?.message ?? reason} END ELSE error_message END,
      error_code=CASE WHEN ${status}='failed' THEN CASE WHEN held_at IS NULL THEN ${stored}::int ELSE ${drop?.code ?? stored}::int END ELSE error_code END,
      held_at=NULL
      WHERE account_id=${accountId}::uuid AND whatsapp_message_id=${event.id} AND
        ((${status}='failed' AND (status IN ('pending','sent') OR (${drop !== null} AND held_at IS NOT NULL AND status='replied'))) OR
        (${status}<>'failed' AND array_position(ARRAY['pending','sent','delivered','read','replied'],${status})
          > array_position(ARRAY['pending','sent','delivered','read','replied'],status)))
      RETURNING id::text AS id, error_code`;
    // Every report ends the hold, also one that does not move the status: "sent" after our own "sent", or any after a reply.
    if (presence[0].held && !recipients.length)
      await tx.$executeRaw`UPDATE broadcast_recipients SET held_at=NULL
        WHERE account_id=${accountId}::uuid AND whatsapp_message_id=${event.id} AND held_at IS NOT NULL`;
    // Meta accepted a campaign message and then refused it for the spam limit, a payment problem or its price: the
    // campaigns it affects pause in this transaction, so the rest of their audience is not burnt.
    // The price answer only when it changed the person now: a repeated status never pauses a resumed campaign again.
    // So does the drop of a held message for the whole business.
    const dropped = status === "failed" && recipients.some((r) => r.error_code === HELD_BUSINESS_DROPPED_CODE);
    const halt = status !== "failed" ? null : dropped ? "held_dropped" : price?.pause && recipients.length ? "max_price" : haltReasonForCode(code);
    if (halt) {
      const owners = await tx.$queryRaw<{ broadcast_id: string; number: string | null }[]>`SELECT DISTINCT broadcast_id::text AS broadcast_id, whatsapp_config_id::text AS number
        FROM broadcast_recipients WHERE account_id=${accountId}::uuid AND whatsapp_message_id=${event.id}`;
      for (const { broadcast_id, number } of owners)
        await haltCampaigns(tx, accountId, { broadcastId: broadcast_id, reason: halt, whatsappConfigId: number, late: true, ...(dropped ? { reportedAt: when } : {}) });
    }
    for (const row of updated) {
      const payload: StatusActionsPayload = { kind: "status", messageId: row.id, accountId,
        conversationId: row.conversation_id, metaMessageId: event.id, status };
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts,lane_key)
        VALUES('inbound.actions',${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${`status:${row.id}:${status}`},${LONG_RETRY_ATTEMPTS},${conversationLaneKey(row.conversation_id)})
        ON CONFLICT(dedupe_key) DO NOTHING`;
    }
    // v2.3-d: a failure may start a backup SMS, a delivery stops one, also when this report changed no row above.
    if (sendFallbackEnabled()) {
      const { followProviderReport } = await import("@/lib/fallback/trigger");
      await followProviderReport(tx, accountId, { messageId: event.id, status, code: code ?? null, at: when,
        changed: updated.length + recipients.length > 0, recipientIds: recipients.map((r) => r.id) });
    }
    // The campaign's failure tag (v1.3-p) follows the recipient in this transaction; last, so its short lock
    // wait covers nothing else.
    if (campaignFailureTagEnabled()) {
      // A reply handled before this status already moved the row to replied, so the update above changed nothing.
      const reached = recipients.length || (status !== "delivered" && status !== "read") ? recipients
        : await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM broadcast_recipients
            WHERE account_id=${accountId}::uuid AND whatsapp_message_id=${event.id} AND status='replied'`;
      await syncFailedTag(tx, accountId, reached.map((r) => r.id), status);
    }
  }, getWorkerPrisma());
}

/** What a completed stage of this message recorded, or undefined while it has none: for a job that ends without asking the stage again. */
export async function completedInboundStage<T>(accountId: string, messageId: string, stage: string): Promise<{ result: T } | undefined> {
  const rows = await withTenant({ accountId, role: "owner" }, tx => tx.$queryRaw<{ context: { result: T } }[]>`SELECT context FROM inbound_action_steps
    WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid AND stage=${stage} AND status='completed'`, getWorkerPrisma());
  return rows[0]?.context;
}

/**
 * Completed results replay; interrupted stages require reconciliation before another external
 * action. A stage that throws NotDispatchedError (it failed before anything could be sent) has its
 * claim released, so the job's normal retry runs it again.
 */
export async function runInboundStage<T>(accountId: string, messageId: string, stage: string, action: () => Promise<T>, assertLease: () => void = () => {}): Promise<T> {
  assertLease();
  const claim = await withTenant({ accountId, role: "owner" }, async tx => {
    const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO inbound_action_steps(account_id,message_id,stage)
      VALUES(${accountId}::uuid,${messageId}::uuid,${stage}) ON CONFLICT(account_id,message_id,stage) DO NOTHING RETURNING id`;
    if (inserted.length) return { claimed: true as const };
    const existing = await tx.$queryRaw<{ status: string; context: { result: T } }[]>`SELECT status,context FROM inbound_action_steps
      WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid AND stage=${stage}`;
    if (existing[0]?.status === "completed") return { claimed: false as const, result: existing[0].context.result };
    throw new UncertainDispatchError();
  }, getWorkerPrisma());
  if (!claim.claimed) return claim.result;
  try {
    assertLease();
    const result = await action();
    const completed = await withTenant({ accountId, role: "owner" }, tx => tx.$executeRaw`UPDATE inbound_action_steps SET status='completed',
      context=${JSON.stringify({ result: result ?? null })}::jsonb,updated_at=NOW()
      WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid AND stage=${stage} AND status='dispatching'`, getWorkerPrisma());
    if (completed !== 1) throw new UncertainDispatchError();
    return result;
  } catch (error) {
    if (error instanceof NotDispatchedError) {
      // Nothing left the system: release this attempt's claim so the job's normal retry runs the
      // stage again. If the release fails, the checkpoint stays and the stage is treated as uncertain.
      const released = await withTenant({ accountId, role: "owner" }, tx => tx.$executeRaw`DELETE FROM inbound_action_steps
        WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid AND stage=${stage} AND status='dispatching'`, getWorkerPrisma())
        .catch(() => 0);
      if (released === 1) throw error;
    }
    try {
      await withTenant({ accountId, role: "owner" }, tx => tx.$executeRaw`UPDATE inbound_action_steps SET status='uncertain',
        last_error='Inbound stage interrupted; reconcile before another external action',updated_at=NOW()
        WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid AND stage=${stage} AND status='dispatching'`, getWorkerPrisma());
    } catch { /* The durable dispatching checkpoint still prevents unsafe replay. */ }
    throw new UncertainDispatchError();
  }
}
