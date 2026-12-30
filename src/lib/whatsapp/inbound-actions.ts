import { createAdminClient } from "@/lib/data/admin";
import { withJobScope } from "@/lib/jobs/scope";
import { resumeAwaitingReply, runAutomationsForTrigger } from "@/lib/automations/engine";
import { dispatchInboundToFlows, startFlowById } from "@/lib/flows/engine";
import { buttonStartsFlow } from "@/lib/flows/engine/entry";
import { flowSend } from "@/lib/flows/channel-send";
import type { ConversationChannel } from "@/types";
import { conversationChannelOf } from "@/lib/inbox/inbox-scope";
import type { ParsedInbound } from "@/lib/flows/types";
import { InstagramError } from "@/lib/instagram/errors";
import { instagramAiReadable, instagramAiUnreadable } from "@/lib/instagram/ai-readable";
import { applyConsentAllChannels, applyInstagramConsent, customKeywords, workerConsentSettings, type InstagramConsentSettings } from "@/lib/contacts/channel-consent";
import { clearExpiredPause, pauseActive } from "@/lib/inbox/automation-pause";
import { dispatchInboundToAiReply, recordUnreadableInbound } from "@/lib/ai/auto-reply";
import { dispatchWebhookEvent } from "@/lib/webhooks/deliver";
import { messageWebhookSource, webhookSourceOptions } from "@/lib/webhooks/source";
import { dispatchQuickReplyAction } from "./quick-reply-actions";
import { runInboundStage, type InboundActionsPayload } from "./ingest";
import { applyConsentKeyword, consentKeyword, quickReplyOptOut, type ConsentKeyword, type CustomConsentKeywords } from "@/lib/contacts/consent";
import { whatsappConsentSettingsEnabled, workerWhatsAppConsentSettings } from "@/lib/contacts/consent-settings";
import { noteStop, recordMessengerConsent, recordStart, stopOvertaken } from "@/lib/contacts/consent-order";
import { messengerAutomationRefusal } from "@/lib/messenger/automation";
import { recordWhatsAppConsent, replyToWhatsAppConsent, resolveWhatsAppInboundConsent } from "@/lib/contacts/whatsapp-consent-inbound";
import { withTenant } from "@/lib/db/tenant";
import { getWorkerPrisma } from "@/lib/db/prisma";
import { applyFormSaveTo, loadFormDefinition } from "./forms/responses";
import type { InboundFormPayload } from "./inbound-structured";
import { asOrderMessagePayload, orderFlowVars, type OrderMessagePayload } from "@/lib/commerce/order-format";
import { sendOrderConfirmation } from "@/lib/commerce/order-confirmation";
import { applyInboundLifecycle } from "@/lib/inbox/lifecycle";
import { applyLabelRules } from "@/lib/inbox/inbox-rules";
import { inQuietTurn, quietChatOpened } from "@/lib/inbox/quiet-chats";
import { sendAwayMessage } from "@/lib/inbox/away-message";
import { queueWaitReply } from "@/lib/inbox/wait-reply-queue";
import { notifyInboundAlerts } from "@/lib/notifications/emit";
import { parseHoldCodeMessage } from "@/lib/appointments/types";
import { handleBookingCode } from "@/lib/appointments/inbound";
import { handleReminderAction, parseReminderActionId } from "@/lib/appointments/reminder-actions";
import { handleShopCartCode, parseShopOrderMessage } from "@/lib/commerce/public-shop";
import { parseCodConfirmReply } from "@/lib/commerce/cart-followups";
import { handleCodConfirmReply } from "@/lib/commerce/cart-followup-jobs";
import { parseStockAlertMessage } from "@/lib/commerce/stock-alerts";
import { handleStockAlertCode } from "@/lib/commerce/stock-alert-jobs";
import { parseReviewReplyId } from "@/lib/commerce/reviews";
import { handleReviewRating, handleReviewText } from "@/lib/commerce/review-jobs";
import { recipientTemplateName } from "@/lib/broadcasts/ab-variants";
import { closeCampaignReply, giveDirectly, savedCampaignReply, saveCampaignReply } from "@/lib/broadcasts/reply-routing";
import { campaignReplyRoutingEnabled } from "@/lib/broadcasts/reply-routing-flag";
import { aiDeploymentEnabled } from "@/lib/ai/gate";
import { enqueueAssessmentForInbound } from "@/lib/ai/assess/enqueue";
import { enqueueAutoLabelForInbound } from "@/lib/ai/auto-label";
import { enqueueTranscriptionForInbound, enqueueVoiceFollowUp } from "@/lib/ai/transcribe/enqueue";
import { voiceTranscriptsEnabled } from "@/lib/ai/transcribe/flag";
import { autoTranslateEnabled } from "@/lib/ai/auto-translate-flag";
import { enqueueAutoTranslateForInbound } from "@/lib/ai/auto-translate";
import { aiCrmWriteEnabled } from "@/lib/ai/crm-reply-flags";
import { enqueueCrmProposalsForInbound } from "@/lib/ai/crm-proposals";
import { voiceRepliesEnabled } from "@/lib/ai/voice-flag";
import { isAiTap, isOwnAiReplyId } from "@/lib/ai/ai-tap";
import { routeSensitiveInbound } from "@/lib/ai/route-to-staff";
import { planIncludes } from "@/lib/billing/feature-gate";
import { attributeChatLink, type ChatLinkMatch } from "@/lib/chat-links/attribute";
import { chatSourceTrackingEnabled } from "@/lib/chat-links/config";
import { withoutRef } from "@/lib/chat-links/ref";
import { spamProtectionEnabled } from "@/lib/inbox/spam/config";
import { NotDispatchedError } from "@/lib/jobs/dispatch";
import { addContactTagAndDispatch } from "@/lib/contacts/tag-events";
import { ContactTagWriteError } from "@/lib/contacts/tag-write";
import { webchatAiEnabled, webchatFlowsEnabled, webchatPopupsEnabled } from "@/lib/webchat/config";
import { handlePopupCode } from "@/lib/webchat/popup-claim";
import { parsePopupCodeMessage } from "@/lib/webchat/popups";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function validatePayload(input: InboundActionsPayload): void {
  if (!input || !["message", "status"].includes(input.kind) ||
    ![input.accountId,input.messageId,input.conversationId].every(value=>typeof value==="string" && uuid.test(value)) ||
    typeof input.metaMessageId!=="string") throw new Error("Invalid inbound actions contract");
  if (input.kind==="message" && (!uuid.test(input.userId) || !uuid.test(input.contactId) ||
    typeof input.contentType!=="string" || (input.contentText!==null && typeof input.contentText!=="string") ||
    (input.interactiveReplyId!==null && typeof input.interactiveReplyId!=="string") ||
    (input.contextMetaId!==undefined && (typeof input.contextMetaId!=="string" || input.contextMetaId.length>256)) ||
    (input.templateQuickReply!==undefined && input.templateQuickReply!==true) ||
    (input.channel!==undefined && input.channel!=="messenger") ||
    [input.spam,input.contactCard,input.ignored,input.quiet,input.opened,input.aiButtonTap].some(flag=>flag!==undefined && flag!==true))) throw new Error("Invalid message actions contract");
  if (input.kind==="message" && input.adReferral!==undefined && !validAdReferral(input.adReferral)) throw new Error("Invalid message actions contract");
  if (input.kind==="status" && !["sent","delivered","read","failed"].includes(input.status)) throw new Error("Invalid status actions contract");
}

/** The optional ad summary (jobs queued before it existed have none). */
function validAdReferral(value: unknown): boolean {
  if (!value || typeof value!=="object" || Array.isArray(value)) return false;
  const r=value as Record<string,unknown>;
  const optional=(v:unknown,max:number)=>v===null||(typeof v==="string"&&v.length<=max);
  return typeof r.id==="string" && uuid.test(r.id) &&
    (r.sourceId===null||(typeof r.sourceId==="string"&&/^[0-9_]{1,64}$/.test(r.sourceId))) &&
    (r.sourceType==="ad"||r.sourceType==="post"||r.sourceType==="unknown") &&
    optional(r.headline,256) && optional(r.sourceUrl,2048);
}

/** The flow engine's view of the referral (never the click id). */
function flowReferral(input: MessageInput): Pick<ParsedInbound,"referral"> {
  const r=input.adReferral;
  return r ? {referral:{source_id:r.sourceId,source_type:r.sourceType,headline:r.headline,source_url:r.sourceUrl}} : {};
}

/** Invoked only from the persisted inbound.actions worker job, never the HTTP acknowledgment. */
export async function processInboundActions(input: InboundActionsPayload, assertLease: ()=>void = ()=>{}): Promise<void> {
  validatePayload(input);
  const scope = {accountId:input.accountId,role:"owner" as const,...(input.kind==="message" ? {userId:input.userId}: {})};
  await withJobScope(scope,async()=>{
    const db=createAdminClient(scope);
    const stage=<T>(name:string,action:()=>Promise<T>)=>runInboundStage(input.accountId,input.messageId,name,action,assertLease);
    if(input.kind==="status") {
      // WhatsApp events keep their call shape: delivery reads the channel from the conversation.
      await stage(`status_webhook:${input.status}`,()=>dispatchWebhookEvent(db,input.accountId,"message.status_updated",{
        whatsapp_message_id:input.metaMessageId,conversation_id:input.conversationId,status:input.status,
      }));
      return;
    }
    // The channel comes from the stored conversation, never from the job payload.
    const stored=await storedConversation(db,input);
    // A website chat message (wc_ id, v1.2-w2) whose conversation is gone runs nothing: it must never
    // fall back to the WhatsApp path (webhooks, automations) for a phone-less web contact. Ids-only log.
    // The same for a Messenger message (v2.3-f), which its job names.
    if(stored.missing&&(input.channel==="messenger"||input.metaMessageId.startsWith("wc_"))) {
      // v2.3-g: a STOP counts all the same, as on Instagram.
      if(input.channel==="messenger"&&inboundConsentKeyword(input,input.contentText??"")==="opt_out") await recordMessengerConsent(input,"opt_out");
      console.info(`[inbound-actions] ${input.channel??"webchat"}_conversation_missing`,{accountId:input.accountId,
        conversationId:input.conversationId,messageId:input.messageId});
      return;
    }
    // Stage 5: a timed pause that has run out is cleared before anything reads
    // bot_paused, so this message reaches flows and automations again. Idempotent;
    // a conversation that is not paused, or paused until resumed, writes nothing.
    if(stored.pauseExpired) await clearExpiredPause(input.accountId,input.conversationId);
    if(stored.channel==="instagram") {
      // A link/unlink can move the conversation to another contact after this job
      // was queued: act for the contact that owns the conversation now, never the
      // queued one (ids-only log).
      const contactId=stored.contactId??input.contactId;
      if(contactId!==input.contactId) console.info("[inbound-actions] contact_rebound",{accountId:input.accountId,
        conversationId:input.conversationId,messageId:input.messageId});
      const run=()=>processInstagramActions(db,{...input,contactId},stage);
      await (input.quiet ? inQuietTurn(run) : run());
      return;
    }
    if(stored.channel==="messenger") {
      await processMessengerActions(db,{...input,contactId:stored.contactId??input.contactId},stage);
      return;
    }
    if(stored.channel==="webchat") {
      // Website chat: routing, alerts and webhooks only (v1.2-w2). Acts for the conversation's current contact.
      await processWebchatActions(db,{...input,contactId:stored.contactId??input.contactId},stage);
      return;
    }
    // spam-a: a chat in Spam now, or when this message arrived, starts nothing: no bot, routing, alert, webhook or AI.
    // STOP/START (with its one confirmation), a submitted form and the customer's own order (its confirmation, and the Yes or
    // Cancel on the cash-on-delivery question) are still recorded and answered.
    // A04: the same for a message an inbox rule ignores (never one of those).
    const spam=(spamProtectionEnabled()&&(stored.spam||input.spam===true))||input.ignored===true;
    // v1.3-j: "(ref CODE)" in a typed message names the tracked link that brought it. The STOP/START words never count
    // such a code, also one that is not this workspace's, so STOP needs no lookup; the inbox and webhooks keep it.
    const tracked=chatSourceTrackingEnabled()&&input.contentType==="text"&&!input.interactiveReplyId;
    const said=input.contentText??"";
    const consentText=tracked ? withoutRef(said) : said;
    // A STOP/START message only records consent, and a blocked contact gets
    // no automated response; both still reach the message.received webhook.
    // v1.1-h (switch on): also the workspace's own words, a Resubscribe tap and one confirmation reply.
    // Before every external stage and other write: an unclear stage ends the job for good, and must not take a STOP or START with it.
    // A START that a later opt-out overtook changes nothing (consent-order.ts): no bot answers it, and neither does the confirmation.
    const consent=whatsappConsentSettingsEnabled() ? await resolveWhatsAppInboundConsent(input,consentText) : null;
    const keyword=consent ? consent.keyword : inboundConsentKeyword(input,consentText);
    // Neither does a STOP that is tried again after a START the customer sent later: it ends no flow and gets no answer.
    let counts=true;
    if(keyword==="opt_out") {
      await noteStop(input.accountId,input.messageId);
      counts=!await stopOvertaken(input,"whatsapp",consent?.settings.all_channels===true);
    }
    if(counts&&consent?.keyword) counts=await recordWhatsAppConsent(db,input,consent);
    else if(counts&&keyword==="opt_out") await applyConsentKeyword(db,input.accountId,input.contactId);
    else if(keyword==="opt_in") await recordStart(input,"whatsapp",false);
    // STOP also ends the contact's running flows, so no timer or payment resume sends more.
    if(keyword==="opt_out"&&counts) await endRunsOnOptOut(db,input);
    // v3.2-d: read only while WEBHOOK_SOURCE_ENABLED is on and an endpoint will receive the webhook. The text goes in only when it can name a tracked link.
    const source=()=>messageWebhookSource({accountId:input.accountId,conversationId:input.conversationId,messageId:input.messageId,
      metaMessageId:input.metaMessageId,linkText:chatSourceTrackingEnabled()&&input.contentType==="text"&&!input.interactiveReplyId ? input.contentText??null : null});
    if(input.wasConversationCreated&&!spam) await stage("conversation_webhook",()=>dispatchWebhookEvent(db,input.accountId,"conversation.created",{
      conversation_id:input.conversationId,contact_id:input.contactId,
    },...webhookSourceOptions(source)));
    // This local update is idempotent and retryable; external stages carry checkpoints below.
    const campaignReply=await markBroadcastReply(db,input);
    const form=await submittedForm(db,input);
    // A trusted submission fills the contact fields its form maps answers to.
    // Idempotent writes, applied whatever the contact's consent: the customer sent them.
    if(form?.trusted&&form.form_id) {
      const definition=await withTenant({accountId:input.accountId,role:"owner"},tx=>loadFormDefinition(tx,input.accountId,form.form_id!),getWorkerPrisma());
      if(definition) await applyFormSaveTo(db,input.accountId,input.contactId,definition,form.answers);
    }
    // Which link it was: a local write, once per message, after STOP is recorded and before the bots and routing. A failure
    // only loses the link. The bots match the message without our own code; an unknown code is the customer's own text.
    let chatLink:ChatLinkMatch|null=null, linkUnknown=false;
    if(tracked) try {
      chatLink=await attributeChatLink({accountId:input.accountId,conversationId:input.conversationId,messageId:input.messageId,text:said});
    } catch(error) {
      linkUnknown=true;
      console.warn("[inbound-actions] chat_link_failed",{category:error instanceof Error ? error.name : "Error"});
    }
    const text=chatLink||linkUnknown ? withoutRef(said) : said;
    const {data:contact,error:contactError}=await db.from("contacts").select("blocked_at")
      .eq("id",input.contactId).eq("account_id",input.accountId).maybeSingle();
    if(contactError) throw new Error("Contact consent lookup failed");
    // Backlog 71: a first reply that starts nothing (STOP, START, a blocked contact, Spam) is the campaign's one turn: no later message gives the chat.
    if(campaignReply&&(keyword||contact?.blocked_at||spam)) await closeCampaignReply(input);
    const order=form ? null : await cartOrder(db,input);
    if(!keyword&&!contact?.blocked_at&&spam) {
      if(input.interactiveReplyId&&parseCodConfirmReply(input.interactiveReplyId))
        await handleCodConfirmReply({accountId:input.accountId,contactId:input.contactId,conversationId:input.conversationId,
          replyId:input.interactiveReplyId},send=>stage("cod_confirm_reply",send));
      if(order) await stage("order_confirmation",()=>sendOrderConfirmation({accountId:input.accountId,userId:input.userId,
        conversationId:input.conversationId,contactId:input.contactId,order}));
    }
    if(!keyword&&!contact?.blocked_at&&!spam) {
      // "BOOK <CODE>" confirms a public booking hold for this sender. Local and
      // transactional (customer messages go out as queued jobs), so it needs no
      // stage checkpoint. It handles only a real code of a workspace with the
      // appointments feature and a booking page; then flows, automations, AI and
      // the away message stay silent. Anything else ("book sunday") falls through.
      const holdCode=input.contentType==="text"&&!input.interactiveReplyId&&!form&&!order ? parseHoldCodeMessage(text) : null;
      const booking=holdCode ? await handleBookingCode({accountId:input.accountId,userId:input.userId,contactId:input.contactId,
        conversationId:input.conversationId,messageId:input.messageId,whatsappConfigId:input.whatsappConfigId??null,code:holdCode}) : {handled:false};
      // "... ORDER <CODE>" from the public shop's "Order on WhatsApp" button: the
      // sender claims the saved cart and gets the checkout link. The reply is
      // one outbound intent inside a stage checkpoint, so a retried job never
      // sends it twice. An unknown code is ordinary text for the bots.
      const cartCode=!holdCode&&input.contentType==="text"&&!input.interactiveReplyId&&!form&&!order ? parseShopOrderMessage(text) : null;
      const shopOrder=cartCode ? await handleShopCartCode({accountId:input.accountId,contactId:input.contactId,
        conversationId:input.conversationId,whatsappConfigId:input.whatsappConfigId??null,code:cartCode},
        send=>stage("shop_cart_code",send)) : {handled:false};
      // "... NOTIFY <CODE>" from the shop's "Notify me on WhatsApp" button: the sender claims the back-in-stock alert
      // (first sender wins, replay-safe, outside the stage) and gets one acknowledgement inside a stage checkpoint.
      // An unknown, expired or foreign code is ordinary text for the bots.
      const alertCode=!holdCode&&!cartCode&&input.contentType==="text"&&!input.interactiveReplyId&&!form&&!order ? parseStockAlertMessage(text) : null;
      const stockAlert=alertCode ? await handleStockAlertCode({accountId:input.accountId,contactId:input.contactId,
        conversationId:input.conversationId,whatsappConfigId:input.whatsappConfigId??null,code:alertCode},
        send=>stage("stock_alert_ack",send)) : {handled:false};
      // "... CODE <8 characters>" from a website pop-up's "Get it on WhatsApp" button (v2.2-f): the sender claims the code (first sender
      // wins, replay-safe, outside the stage), their opt-in is recorded and the owner's reply is one send inside a stage checkpoint.
      // An unknown, expired, foreign, second or repeated code is ordinary text for the bots.
      const popupCode=webchatPopupsEnabled()&&!holdCode&&!cartCode&&!alertCode&&input.contentType==="text"&&!input.interactiveReplyId&&!form&&!order
        ? parsePopupCodeMessage(text) : null;
      const popup=popupCode ? await handlePopupCode({accountId:input.accountId,contactId:input.contactId,messageId:input.messageId,
        conversationId:input.conversationId,whatsappConfigId:input.whatsappConfigId??null,code:popupCode},
        send=>stage("web_popup_reply",send)) : {handled:false,outcome:null};
      // A tap on the COD confirmation buttons (codc:<order>:yes|no) from the order's own contact: the answer is stored
      // (replay-safe, outside the stage) and the one thank-you reply is a stage checkpoint. Any other id is ordinary.
      const codConfirm=!holdCode&&input.interactiveReplyId&&parseCodConfirmReply(input.interactiveReplyId)
        ? await handleCodConfirmReply({accountId:input.accountId,contactId:input.contactId,conversationId:input.conversationId,
          replyId:input.interactiveReplyId},send=>stage("cod_confirm_reply",send)) : {handled:false};
      // A tap on a review star row (rvw:<order>:<product>:<1-5>) from the order's own contact stores the rating (replay-safe,
      // outside the stage) and the one thank-you is a stage checkpoint. Any other id is ordinary.
      const reviewTap=!holdCode&&input.interactiveReplyId&&parseReviewReplyId(input.interactiveReplyId)
        ? await handleReviewRating({accountId:input.accountId,contactId:input.contactId,conversationId:input.conversationId,
          messageId:input.messageId,replyId:input.interactiveReplyId},send=>stage("review_rating_ack",send)) : {handled:false};
      // A plain 1 to 5 after a template review request, or the words after a rating (next message within 30 minutes). Shop
      // commands, a pop-up's own code and STOP are never taken. A thank-you after a typed rating is a stage checkpoint.
      const reviewText=!holdCode&&!cartCode&&!alertCode&&(!popupCode||popup.outcome==="code_unknown")&&!reviewTap.handled&&input.contentType==="text"&&!input.interactiveReplyId&&!form&&!order
        ? await handleReviewText({accountId:input.accountId,contactId:input.contactId,conversationId:input.conversationId,
          messageId:input.messageId,text},send=>stage("review_text_ack",send)) : {handled:false};
      const review=reviewTap.handled||reviewText.handled;
      // A tap on a reminder's Confirm / Reschedule / Cancel (appt:c|r|x:<appointment>:<version>) from the booking's own
      // contact: the change is replay-safe outside the stage, the one reply is a stage checkpoint. Any other id is ordinary.
      const reminderTap=!holdCode&&input.interactiveReplyId&&parseReminderActionId(input.interactiveReplyId)
        ? await handleReminderAction({accountId:input.accountId,contactId:input.contactId,conversationId:input.conversationId,
          messageId:input.messageId,replyId:input.interactiveReplyId},send=>stage("appointment_reminder_reply",send)) : {handled:false};
      // A02: a contact card is only for the team. It still gets routing and alerts, and as a new customer's first message the
      // automations for a new contact, a first message and an ad; never a keyword, flow, waiting reply, away message or AI.
      if(input.contactCard) await runAutomations(input,"",arrivalTriggers(input),stage);
      const aiDeferred=!input.contactCard&&!booking.handled&&!reminderTap.handled&&!shopOrder.handled&&!stockAlert.handled&&!popup.handled&&!codConfirm.handled&&!review
        ? await respondAutomatically(db,input,text,stage,Boolean(form)||Boolean(order),campaignReply) : false;
      // After the flow and automations, so an unresolved confirmation never holds them back.
      if(order) await stage("order_confirmation",()=>sendOrderConfirmation({accountId:input.accountId,userId:input.userId,
        conversationId:input.conversationId,contactId:input.contactId,order}));
      // Lifecycle and routing once the bots had their turn (a voice note being written out: held back for its follow-up job). Local and
      // transactional, so a retried job repeats it safely without a checkpoint.
      const lifecycle=await applyInboundLifecycle({accountId:input.accountId,conversationId:input.conversationId,
        contactId:input.contactId,messageId:input.messageId,text,...(aiDeferred ? {aiTurn:aiDeferred} : {})});
      await alertTeam(input);
      await labelByRules(input,text);
      // A04 237: the holding reply looks again after the workspace's minutes. Local, once per message; before the away message,
      // whose unclear send would stop the job.
      await queueWaitReply(input.accountId,input.messageId);
      // Out of hours and nobody automatic answered: the away message, once per window.
      if(!input.contactCard&&!aiDeferred&&!booking.handled&&!reminderTap.handled&&!shopOrder.handled&&!stockAlert.handled&&!popup.handled&&!codConfirm.handled&&!review&&!lifecycle.botOwned&&!lifecycle.botReplied) await stage("away_message",()=>sendAwayMessage({accountId:input.accountId,
        userId:input.userId,conversationId:input.conversationId,contactId:input.contactId,messageId:input.messageId}));
    }
    if(keyword&&!contact?.blocked_at&&!spam) await labelByRules(input,text);
    const tagId=chatLink?.tagId, linkContact=chatLink?.contactId;
    if(keyword!=="opt_out"&&!contact?.blocked_at&&!spam&&tagId&&linkContact)
      await stage("chat_link_tag",()=>tagFromChatLink(db,{...input,contactId:linkContact},tagId));
    if(!spam) await stage("message_webhook",()=>dispatchWebhookEvent(db,input.accountId,"message.received",{
      conversation_id:input.conversationId,contact_id:input.contactId,whatsapp_message_id:input.metaMessageId,
      content_type:input.contentType,content_text:input.contentText,
    },...webhookSourceOptions(source)));
    // The only send for a STOP/START, so it comes last: an unclear result stops the job here, after the consent, the
    // ended flows and the webhook.
    if(consent?.keyword&&counts) await replyToWhatsAppConsent(input,consent,stage);
    // Advisory AI assessment (Phase 13): only queues a debounced job for typed
    // customer text, never sends, and never throws. The env check keeps the
    // stage off the hot path when the deployment kill switch is off.
    if(!keyword&&!contact?.blocked_at&&!spam&&input.contentType==="text"&&!input.interactiveReplyId&&text.trim()&&aiDeploymentEnabled())
      await stage("ai_assess",()=>enqueueAssessmentForInbound(input.accountId,input.conversationId));
    if(!keyword&&!contact?.blocked_at&&!spam) await transcribeStage(input,stage);
    if(!keyword&&!contact?.blocked_at&&!spam&&input.contentType==="text"&&!input.interactiveReplyId&&text.trim()&&aiDeploymentEnabled())
      await aiAssistantStages(input,text,stage);
    if(!keyword&&!contact?.blocked_at&&!spam) {
      await translateStage(input,stage);
      await crmProposalsStage(input,stage);
    }
  });
}

/** v1.1-l: members who chose "every new message" or "new leads", once routing has settled who has the chat. Never
 * throws, sends nothing itself, and a retried job adds nothing (dedupe keys), so it needs no stage checkpoint. */
function alertTeam(input:MessageInput) {
  return notifyInboundAlerts({accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
    messageId:input.messageId,isFirstInboundMessage:input.isFirstInboundMessage===true});
}

/** A04: labels from the workspace's inbox rules, once the bots had their turn. Local and idempotent, so it needs no stage
 * checkpoint; before the away message, whose unclear send would stop the job. Never throws: a label holds nothing else back. */
async function labelByRules(input:MessageInput,text:string): Promise<void> {
  try {
    await applyLabelRules({accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
      messageId:input.messageId,text,opened:input.opened===true||input.quiet===true});
  } catch(error) {
    console.error("[inbound-actions] label_rules_failed",{accountId:input.accountId,category:error instanceof Error ? error.name : "Error",code:(error as {code?:string}|null)?.code});
  }
}

/**
 * Assistant features that act on every conversation (both channels), after the
 * bots had their turn: route a sensitive question to staff (deterministic, no
 * provider call) and queue auto-labelling of a new conversation (one job per
 * conversation). Each checks its own workspace switch and the token budget and never throws.
 */
async function aiAssistantStages(input:MessageInput,text:string,stage:Stage): Promise<void> {
  await stage("ai_route_staff",()=>routeSensitiveInbound({accountId:input.accountId,conversationId:input.conversationId,
    contactId:input.contactId,configOwnerUserId:input.userId,text}));
  if(input.wasConversationCreated||input.isFirstInboundMessage)
    await stage("ai_label",()=>enqueueAutoLabelForInbound(input.accountId,input.conversationId));
}

/** v1.5-a: queues a customer voice note to be written out for the team. Never throws, calls no provider and sends nothing. */
async function transcribeStage(input:MessageInput,stage:Stage): Promise<void> {
  if(voiceTranscriptsEnabled()&&input.contentType==="audio"&&aiDeploymentEnabled())
    await stage("ai_transcribe",()=>enqueueTranscriptionForInbound(input.accountId,input.messageId));
}

/** v3.4-c: queues a customer's message to be translated for the team, on every channel with incoming messages (SMS has none). Also
 * for a contact who unsubscribed: staff still read and answer them. Never throws, calls no provider and sends nothing. */
async function translateStage(input:MessageInput,stage:Stage): Promise<void> {
  if(autoTranslateEnabled()&&!input.interactiveReplyId&&(input.contentText??"").trim()&&aiDeploymentEnabled())
    await stage("ai_auto_translate",()=>enqueueAutoTranslateForInbound(input.accountId,input.messageId));
}

/** v3.4-e: queues a customer's typed text to be read for values of chosen CRM fields, on every channel, also in chats staff answer. Never
 * throws, calls no provider and no CRM, and sends nothing. */
async function crmProposalsStage(input:MessageInput,stage:Stage): Promise<void> {
  if(aiCrmWriteEnabled()&&input.contentType==="text"&&!input.interactiveReplyId&&(input.contentText??"").trim()&&aiDeploymentEnabled())
    await stage("ai_crm_proposals",()=>enqueueCrmProposalsForInbound(input.accountId,input.conversationId));
}

/** v1.5-b: a voice note nothing answered is written out and gets its bots' turn in its own job, which also routes the chat and
 * sends the away message. Never throws, calls no provider and sends nothing. False: the note stays unreadable, as before. */
async function voiceFollowUpStage(input:MessageInput,stage:Stage,aiFallback:boolean): Promise<boolean> {
  if(!voiceRepliesEnabled()||input.contentType!=="audio"||input.interactiveReplyId) return false;
  return await stage("voice_followup",()=>enqueueVoiceFollowUp({accountId:input.accountId,conversationId:input.conversationId,messageId:input.messageId,
    inboundMessageId:input.metaMessageId,configOwnerUserId:input.userId,requireHandoffOnUnavailable:aiFallback}))===true;
}

type Stage=<T>(name:string,action:()=>Promise<T>)=>Promise<T>;
/** Inbound message types the AI auto-reply cannot read. */
const UNREADABLE_FOR_AI=new Set(["image","audio","video","document","location"]);

/**
 * Typed STOP/START, or a template quick-reply tap ("Stop promotions") whose label
 * or payload is an opt-out. List, button-message, form and flow replies never count.
 */
function inboundConsentKeyword(input:MessageInput,text:string,custom?:CustomConsentKeywords) {
  if(input.contentType==="text"&&!input.interactiveReplyId) return consentKeyword(text,custom);
  return input.templateQuickReply ? quickReplyOptOut(input.contentText,input.interactiveReplyId) : null;
}
type MessageInput=Extract<InboundActionsPayload,{kind:"message"}>;
type Db=ReturnType<typeof createAdminClient>;

/**
 * The stored conversation's channel and current contact. Only a stored
 * Instagram conversation (Phase 11) takes the Instagram path and only a stored
 * website chat (v1.2-w2) the website chat path and a Messenger chat (v2.3-f) its own; every other row keeps the WhatsApp path.
 * A chat that is gone: from the job (a Messenger or website chat message is dropped before that).
 */
async function storedConversation(db:Db,input:MessageInput): Promise<{channel:ConversationChannel;contactId:string|null;pauseExpired:boolean;missing:boolean;spam:boolean}> {
  const {data,error}=await db.from("conversations").select(spamProtectionEnabled() ? "channel,contact_id,bot_paused,bot_paused_until,spam_at" : "channel,contact_id,bot_paused,bot_paused_until")
    .eq("account_id",input.accountId).eq("id",input.conversationId).maybeSingle();
  if(error) throw new Error("Conversation channel lookup failed");
  const row=data as {channel?:string|null;contact_id?:string|null;bot_paused?:boolean|null;bot_paused_until?:string|null;spam_at?:string|null}|null;
  // Without the chat (deleted while its job ran) as recordWaitingStops tells them apart: a WhatsApp message names its number.
  const channel=row ? conversationChannelOf(row) : input.channel ?? (input.whatsappConfigId ? "whatsapp" : "instagram");
  return {channel,contactId:row?.contact_id??null,
    pauseExpired:Boolean(row?.bot_paused)&&!pauseActive(row),missing:!row,spam:Boolean(row?.spam_at)};
}

/**
 * Website chat inbound (v1.2-w2): the conversation.created webhook, lifecycle and routing (assignment,
 * SLA, alerts) unless the contact is blocked, and the message.received webhook, each webhook behind its
 * own stage checkpoint and sent only to endpoints that opted into 'webchat'. v1.5-i: with WEBCHAT_AI_ENABLED
 * on, the AI auto-reply runs for a visitor's text (its own stage, before lifecycle, as on Instagram; it reads
 * the workspace and widget switches itself), and an image or document is recorded as unreadable. left-e: with
 * WEBCHAT_FLOWS_ENABLED on, flows come first (their own stage); the AI runs only when no flow took the message
 * or a menu handed the question to it, so one visitor message never gets two answers. Nothing else
 * runs on a web chat, except the translation of the message for staff (v3.4-c): no consent keywords, automation rules, AI assessment, labels or routing to staff, away
 * message, campaign reply credit, forms, orders or booking codes.
 */
async function processWebchatActions(db:Db,input:MessageInput,stage:Stage): Promise<void> {
  if(input.wasConversationCreated) await stage("conversation_webhook",()=>dispatchWebhookEvent(db,input.accountId,"conversation.created",{
    conversation_id:input.conversationId,contact_id:input.contactId,channel:"webchat",
  },...webhookSourceOptions(null,{channel:"webchat"})));
  const {data:contact,error}=await db.from("contacts").select("blocked_at")
    .eq("id",input.contactId).eq("account_id",input.accountId).maybeSingle();
  if(error) throw new Error("Contact lookup failed");
  if(!(contact as {blocked_at?:string|null}|null)?.blocked_at) {
    let consumed=false,aiFallback=false;
    if(webchatFlowsEnabled()) {
      // Read before the stage claims its checkpoint: a failed read is then retried with nothing decided.
      const message=await webchatFlowMessage(db,input,input.contentText??"");
      const flow=await stage("flow",()=>dispatchInboundToFlows({
        accountId:input.accountId,userId:input.userId,contactId:input.contactId,conversationId:input.conversationId,
        message,isFirstInboundMessage:input.isFirstInboundMessage,isNewContact:input.wasContactCreated===true,
      })) as Awaited<ReturnType<typeof dispatchInboundToFlows>>|null|undefined;
      // A stage without a stored decision counts as taken: never a second responder on a replay.
      consumed=!flow||flow.consumed;
      aiFallback=flow?.outcome==="ai_fallback";
    }
    // A menu set to "answer with AI" keeps its run and hands this question over (consumed, outcome 'ai_fallback'). With the
    // AI switched off that call hands the chat to a person instead of leaving the visitor without an answer.
    let aiDeferred=false;
    if(aiFallback||(!consumed&&webchatAiEnabled())) {
      const ai={accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
        configOwnerUserId:input.userId,inboundMessageId:input.metaMessageId};
      if(input.contentType==="text"&&(input.contentText??"").trim()) aiDeferred=(await stage("ai_reply",()=>dispatchInboundToAiReply({
        ...ai,inboundRowId:input.messageId,routingChecked:true,requireHandoffOnUnavailable:aiFallback,waitForBurst:true,
      })))==="deferred";
      else if(input.contentType==="image"||input.contentType==="document") await stage("ai_media_skip",()=>recordUnreadableInbound(ai));
    }
    await applyInboundLifecycle({accountId:input.accountId,
      conversationId:input.conversationId,contactId:input.contactId,messageId:input.messageId,text:input.contentText??"",...(aiDeferred ? {aiTurn:"deferred" as const} : {})});
    await alertTeam(input);
  }
  await stage("message_webhook",()=>dispatchWebhookEvent(db,input.accountId,"message.received",{
    conversation_id:input.conversationId,contact_id:input.contactId,channel:"webchat",webchat_message_id:input.messageId,
    content_type:input.contentType,content_text:input.contentText,
  },...webhookSourceOptions(null,{channel:"webchat"})));
  if(!(contact as {blocked_at?:string|null}|null)?.blocked_at) {
    await translateStage(input,stage);
    await crmProposalsStage(input,stage);
  }
}

/**
 * Messenger inbound (v2.3-f, v2.3-g): a typed STOP or START first, then the conversation.created webhook, the flows, lifecycle, routing
 * and alerts unless the contact is blocked, and the message.received webhook; each external step behind its own stage checkpoint, the
 * webhooks sent only to endpoints that opted into 'messenger'. A STOP or START is recorded whatever the switch and the plan say, only
 * records consent (built-in words, no confirmation) and is still routed, so a person sees it. No flow answers it, nor a blocked contact, one who
 * sent STOP, or while MESSENGER_AUTOMATION_ENABLED is off or the plan has no Messenger: then a waiting run ends without a send.
 * No automation rule, label or old-style step runs here.
 */
async function processMessengerActions(db:Db,input:MessageInput,stage:Stage): Promise<void> {
  const about={conversation_id:input.conversationId,contact_id:input.contactId,channel:"messenger"};
  const options=webhookSourceOptions(null,{channel:"messenger"});
  // Before every stage: an unclear one ends the job for good, and must not take a STOP or START with it.
  const keyword=inboundConsentKeyword(input,input.contentText??"");
  if(keyword) await recordMessengerConsent(input,keyword);
  if(input.wasConversationCreated) await stage("conversation_webhook",()=>dispatchWebhookEvent(db,input.accountId,"conversation.created",about,...options));
  const {data:contact,error}=await db.from("contacts").select("blocked_at")
    .eq("id",input.contactId).eq("account_id",input.accountId).maybeSingle();
  if(error) throw new Error("Contact lookup failed");
  if(!(contact as {blocked_at?:string|null}|null)?.blocked_at) {
    const refusal=await messengerAutomationRefusal(input.accountId,input.contactId);
    if(refusal==="channel_off") await endMessengerRuns(db,input);
    let aiDeferred=false;
    if(!keyword&&!refusal) {
      // Read before the stage claims its checkpoint: a failed read is then retried with nothing decided.
      const message=await flowMessage(db,input,input.contentText??"");
      const flow=await stage("flow",()=>dispatchInboundToFlows({
        accountId:input.accountId,userId:input.userId,contactId:input.contactId,conversationId:input.conversationId,
        message,isFirstInboundMessage:input.isFirstInboundMessage,isNewContact:input.wasContactCreated===true,
      })) as Awaited<ReturnType<typeof dispatchInboundToFlows>>|null|undefined;
      // The AI only when no flow took the message, or a menu handed it over ('ai_fallback'). A stage without a stored decision counts as
      // taken: never a second responder on a replay. Typed words only: a tap belongs to a flow. The AI waits for the rest of a burst; its
      // own job then answers once, and sends the away message when it did not.
      const aiFallback=flow?.outcome==="ai_fallback";
      if((aiFallback||flow?.consumed===false)&&!input.interactiveReplyId) {
        const ai={accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
          configOwnerUserId:input.userId,inboundMessageId:input.metaMessageId};
        if(input.contentType==="text"&&(input.contentText??"").trim()) aiDeferred=(await stage("ai_reply",()=>dispatchInboundToAiReply({
          ...ai,inboundRowId:input.messageId,routingChecked:true,requireHandoffOnUnavailable:aiFallback,waitForBurst:true,
        })))==="deferred";
        else if(UNREADABLE_FOR_AI.has(input.contentType)) await stage("ai_media_skip",()=>recordUnreadableInbound(ai));
      }
    }
    const lifecycle=await applyInboundLifecycle({accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
      messageId:input.messageId,text:input.contentText??"",...(aiDeferred ? {aiTurn:"deferred" as const} : {})});
    await alertTeam(input);
    // Out of hours and nobody automatic answered: the away message, once per closed period. After the alert, which an unclear send must not hold back.
    if(!keyword&&!refusal&&!aiDeferred&&!lifecycle.botOwned&&!lifecycle.botReplied) await stage("away_message",()=>sendAwayMessage({accountId:input.accountId,
      userId:input.userId,conversationId:input.conversationId,contactId:input.contactId,messageId:input.messageId}));
  }
  await stage("message_webhook",()=>dispatchWebhookEvent(db,input.accountId,"message.received",{
    ...about,messenger_message_id:input.metaMessageId,content_type:input.contentType,content_text:input.contentText,
  },...options));
  if(!keyword&&!(contact as {blocked_at?:string|null}|null)?.blocked_at) {
    await translateStage(input,stage);
    await crmProposalsStage(input,stage);
  }
}

/**
 * Instagram inbound: STOP/START consent, the conversation.created webhook,
 * then flows, the Instagram automations (Stage 1), the Instagram AI
 * auto-reply, lifecycle and routing (channel-neutral), the away message, and
 * the message.received webhook (Stage 2), each external step behind its own
 * stage checkpoint, in the WhatsApp order. The AI reply and the away message
 * read their own Instagram switches (both off by default) and check the
 * 24-hour window themselves, skipping with a reason when it is closed.
 * A typed reply to a story reaches the AI like text; an emoji-only story
 * reaction, a share or a story mention is recorded as unreadable for a person
 * (src/lib/instagram/ai-readable.ts). Webhooks go only to endpoints that opted into Instagram and carry the
 * Instagram ids, never a phone number. Still skipped because they are
 * WhatsApp-only: campaign reply credit, WhatsApp forms, cart orders and their
 * confirmation, and BOOK codes.
 * A04: a message an inbox rule ignores runs nothing but the consent words. A quiet one runs flows and automations; the chat
 * stays closed, without routing, alert, labels or away message, unless one of them handed it over or assigned somebody.
 */
async function processInstagramActions(db:Db,input:MessageInput,stage:Stage): Promise<void> {
  const text=input.contentText??"";
  // Stage 5: Instagram consent is per channel. STOP (built-in or the workspace's
  // own words) sets instagram_opted_out_at only and ends the contact's Instagram
  // runs; START clears it. The contact-wide WhatsApp opt-out is touched only with the
  // workspace's all-channels switch (instagramConsentOnAllChannels).
  const consent=await workerConsentSettings(input.accountId);
  const keyword=inboundConsentKeyword(input,text,customKeywords(consent));
  // Before every stage: an unclear one ends the job for good, and must not take a STOP or START with it.
  // A START that a later opt-out overtook, or a STOP that a later START did, changes nothing and gets no answer (consent-order.ts).
  let counts=true;
  if(keyword==="opt_out") {
    await noteStop(input.accountId,input.messageId);
    counts=!await stopOvertaken(input,"instagram",await instagramConsentOnAllChannels(input.accountId));
    if(counts) await recordInstagramStop(input);
  } else if(keyword) counts=await recordStart(input,"instagram",await instagramConsentOnAllChannels(input.accountId));
  if(input.wasConversationCreated&&!input.ignored) await stage("conversation_webhook",()=>dispatchWebhookEvent(db,input.accountId,"conversation.created",{
    conversation_id:input.conversationId,contact_id:input.contactId,channel:"instagram",
  },...webhookSourceOptions(null,{channel:"instagram"})));
  // A plan without Instagram: the message was stored and is routed below, but nothing automatic
  // answers (no consent reply, flow, automation, AI or away message). STOP/START is recorded above.
  const planned=await planIncludes(input.accountId,"instagram");
  if(keyword&&counts&&planned) await respondToInstagramConsent(input,keyword,consent,stage);
  if(input.ignored) return;
  const {data:contact,error:contactError}=await db.from("contacts").select("blocked_at,instagram_opted_out_at")
    .eq("id",input.contactId).eq("account_id",input.accountId).maybeSingle();
  if(contactError) throw new Error("Contact consent lookup failed");
  // A STOP/START message only records consent, a blocked contact gets no
  // automated response, and an Instagram-unsubscribed contact gets no flow,
  // automation, AI or away reply (agents still answer by hand). The gate sits
  // after the keyword check, so START always works. All still reach the
  // message.received webhook.
  const unsubscribed=Boolean((contact as {instagram_opted_out_at?:string|null}|null)?.instagram_opted_out_at);
  const open=async()=>!input.quiet||await quietChatOpened(input.accountId,input.conversationId);
  if(!keyword&&!contact?.blocked_at&&(unsubscribed||!planned)) {
    // Lifecycle and routing still run, so a person sees and answers the message.
    if(await open()) {
      await applyInboundLifecycle({accountId:input.accountId,conversationId:input.conversationId,
        contactId:input.contactId,messageId:input.messageId,text});
      await alertTeam(input);
      await labelByRules(input,text);
    }
  } else if(!keyword&&!contact?.blocked_at) {
    // Read before the stage claims its checkpoint: a failed read sends nothing, so the job retries.
    const message=await flowMessage(db,input,text);
    const flow=await stage("flow",()=>dispatchInboundToFlows({
      accountId:input.accountId,userId:input.userId,contactId:input.contactId,conversationId:input.conversationId,
      message,
      isFirstInboundMessage:input.isFirstInboundMessage,
      isNewContact:input.wasContactCreated===true,
    }));
    const automations=flow?.consumed ? {replied:false as const,matched:false} : await respondWithInstagramAutomations(input,text,stage);
    const aiFallback=flow?.outcome==="ai_fallback"||automations.replied==="ai_fallback";
    const unanswered=!flow?.consumed&&!automations.replied&&!automations.matched;
    // As on WhatsApp, the AI waits a few seconds for the rest of a burst ("deferred"): its job then
    // answers once and takes over the away message for this inbound.
    let aiDeferred=false, transcribing=false;
    if((aiFallback||unanswered)&&!input.interactiveReplyId&&instagramAiReadable(input.contentType,text)) aiDeferred=(await stage("ai_reply",()=>dispatchInboundToAiReply({
      accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
      configOwnerUserId:input.userId,inboundMessageId:input.metaMessageId,inboundRowId:input.messageId,
      routingChecked:true,requireHandoffOnUnavailable:aiFallback,waitForBurst:true,
    })))==="deferred";
    else if((aiFallback||unanswered)&&await voiceFollowUpStage(input,stage,aiFallback)) transcribing=true;
    else if((aiFallback||unanswered)&&!input.quiet&&!input.interactiveReplyId&&instagramAiUnreadable(input.contentType,text)) await stage("ai_media_skip",()=>recordUnreadableInbound({
      accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
      configOwnerUserId:input.userId,inboundMessageId:input.metaMessageId,
    }));
    if(await open()) {
      const lifecycle=await applyInboundLifecycle({accountId:input.accountId,conversationId:input.conversationId,
        contactId:input.contactId,messageId:input.messageId,text,...(transcribing ? {aiTurn:"transcribing" as const} : aiDeferred ? {aiTurn:"deferred" as const} : {})});
      // Before the away message, as on WhatsApp: a failed or unclear away send must not hold the alert back.
      await alertTeam(input);
      await labelByRules(input,text);
      await queueWaitReply(input.accountId,input.messageId);
      // Out of hours and nobody automatic answered: the away message, once per window.
      if(!aiDeferred&&!transcribing&&!lifecycle.botOwned&&!lifecycle.botReplied) await stage("away_message",()=>sendAwayMessage({accountId:input.accountId,
        userId:input.userId,conversationId:input.conversationId,contactId:input.contactId,messageId:input.messageId}));
    }
  } else if(keyword&&!contact?.blocked_at) await labelByRules(input,text);
  await stage("message_webhook",()=>dispatchWebhookEvent(db,input.accountId,"message.received",{
    conversation_id:input.conversationId,contact_id:input.contactId,channel:"instagram",instagram_message_id:input.metaMessageId,
    content_type:input.contentType,content_text:input.contentText,
  },...webhookSourceOptions(null,{channel:"instagram"})));
  if(planned&&!keyword&&!contact?.blocked_at&&!unsubscribed&&instagramAiReadable(input.contentType,text)&&!input.interactiveReplyId&&aiDeploymentEnabled())
    await aiAssistantStages(input,text,stage);
  if(planned&&!keyword&&!contact?.blocked_at&&!unsubscribed) await transcribeStage(input,stage);
  if(planned&&!keyword&&!contact?.blocked_at) {
    await translateStage(input,stage);
    await crmProposalsStage(input,stage);
  }
}

/** Whether the workspace chose that an Instagram STOP or START counts on every channel (v1.1-h, switch on). */
async function instagramConsentOnAllChannels(accountId:string): Promise<boolean> {
  return whatsappConsentSettingsEnabled()&&(await workerWhatsAppConsentSettings(accountId)).all_channels;
}

async function recordInstagramStop({accountId,contactId}:Pick<MessageInput,"accountId"|"contactId">): Promise<void> {
  if(await instagramConsentOnAllChannels(accountId)) await applyConsentAllChannels(accountId,contactId,"opted_out","instagram");
  else await applyInstagramConsent(accountId,contactId,"opted_out");
}

/**
 * The answer to an Instagram STOP or START the caller already recorded:
 * the workspace's confirmation and attached flow, each at most once per
 * inbound message. The confirmation is one text through the Instagram sender
 * (flowSend: window and account re-checked, outbound intent keyed by the
 * message), answering inside the window the keyword just opened; a webhook
 * redelivery or retried job finds the stage checkpoint and the intent and
 * sends nothing more. A refusal (closed window, unusable account) is a skip:
 * consent is already recorded. The attached opt-out flow may run that one time.
 */
async function respondToInstagramConsent(input:MessageInput,keyword:ConsentKeyword,consent:InstagramConsentSettings,stage:Stage): Promise<void> {
  const reply=keyword==="opt_out" ? consent.opt_out_reply : consent.opt_in_reply;
  if(reply) await stage(`consent_reply:${keyword}`,async()=>{
    try {
      await flowSend({account_id:input.accountId,conversation_id:input.conversationId},`consent:${input.messageId}:${keyword}`,
        {kind:"text",args:{accountId:input.accountId,userId:input.userId,conversationId:input.conversationId,contactId:input.contactId,text:reply}});
      return "sent";
    } catch(error) {
      // UncertainDispatchError propagates: the checkpoint records it for reconciliation, never a resend.
      if(error instanceof InstagramError) {
        console.info("[inbound-actions] consent_reply_skipped",{accountId:input.accountId,conversationId:input.conversationId,code:error.code});
        return "skipped";
      }
      throw error;
    }
  });
  const flowId=keyword==="opt_out" ? consent.opt_out_flow_id : consent.opt_in_flow_id;
  if(flowId) await stage(`consent_flow:${keyword}`,()=>startFlowById({accountId:input.accountId,flowId,userId:input.userId,
    contactId:input.contactId,conversationId:input.conversationId,entryLimit:false,
    message:{kind:"text",text:input.contentText??"",meta_message_id:input.metaMessageId}}));
}

/**
 * Instagram automations for a message no flow took: a run parked at an
 * Instagram menu takes the reply first; otherwise the triggers Instagram
 * offers fire, in the WhatsApp order, each behind its own stage checkpoint.
 * Only Instagram automations run (runAutomationsForTrigger filters by
 * channel), and their sends go through the Instagram window checks. Returns
 * whether a parked run took the reply ('ai_fallback' when a menu reserved typed
 * text for the AI) and whether any automation matched, so the AI never answers
 * a message an automation already answered.
 */
async function respondWithInstagramAutomations(input:MessageInput,text:string,stage:Stage): Promise<{replied:boolean|"ai_fallback";matched:boolean}> {
  const context={message_text:text,conversation_id:input.conversationId,interactive_reply_id:input.interactiveReplyId??undefined,...(input.aiButtonTap ? {tap:true as const} : {})};
  const replied=await stage("reply_resume",()=>resumeAwaitingReply({
    accountId:input.accountId,contactId:input.contactId,channel:"instagram",reserveMenuTextForAi:input.contentType==="text",context,
  }));
  if(replied) return {replied,matched:false};
  const triggers:Array<"first_inbound_message"|"new_contact_created"|"new_message_received"|"keyword_match"|"interactive_reply">=[];
  if(input.isFirstInboundMessage) triggers.push("first_inbound_message");
  if(input.wasContactCreated) triggers.push("new_contact_created");
  triggers.push("new_message_received","keyword_match");
  if(input.interactiveReplyId) triggers.push("interactive_reply");
  let matched=false;
  for(const triggerType of triggers) {
    const result=await stage(`automation:${triggerType}`,()=>runAutomationsForTrigger({
      accountId:input.accountId,channel:"instagram",triggerType,contactId:input.contactId,context,
    }));
    // A replayed stage that persisted null: its decision is unknown, so no second responder.
    matched=matched||result!==false;
  }
  return {replied:false,matched};
}

/** Matches analytics (lib/analytics/queries REPLY_WINDOW): a later message is not a campaign reply. */
export const BROADCAST_REPLY_WINDOW_MS=72*3_600_000;
const OPEN_RECIPIENT=["sent","delivered","read"];

/** The tag of the tracked link that brought the message (v1.3-j); it can start automations.
 * A tag or contact deleted meanwhile is skipped. A failed lookup or write sent nothing, so the job's retry runs it again. */
async function tagFromChatLink(db:Db,input:MessageInput,tagId:string) {
  try {
    return await addContactTagAndDispatch({db,accountId:input.accountId,contactId:input.contactId,tagId,
      context:{conversation_id:input.conversationId},channel:"whatsapp"});
  } catch(error) {
    if(!(error instanceof ContactTagWriteError)) throw error;
    if(error.status!==404) throw new NotDispatchedError("Chat link tag write failed");
    console.warn("[inbound-actions] chat_link_tag_skipped",{accountId:input.accountId,contactId:input.contactId,tagId});
    return {added:false,dispatched:false};
  }
}

/**
 * Marks the contact's latest open campaign send as replied, but only one sent
 * from the number this message came in on, within the reply window. Campaigns
 * from before numbers were recorded (NULL) count as the default number's.
 * True when it is the first reply to a campaign that may give the chat to someone (backlog 71); always false with that switch off.
 * Instagram and SMS campaigns have no number either; a WhatsApp message is no answer to them.
 */
async function markBroadcastReply(db:Db,input:MessageInput): Promise<boolean> {
  const routing=campaignReplyRoutingEnabled();
  // A repeated job must not count the same message for an older campaign too.
  const saved=routing ? await savedCampaignReply(input) : null;
  if(saved) return saved.mayAssign;
  const {data:conversation,error:conversationError}=await db.from("conversations").select("whatsapp_config_id")
    .eq("account_id",input.accountId).eq("id",input.conversationId).maybeSingle();
  if(conversationError) throw new Error("Broadcast reply lookup failed");
  const numberId=(conversation as {whatsapp_config_id?:string|null}|null)?.whatsapp_config_id??null;
  const {data:numbers,error:numberError}=await db.from("whatsapp_config").select("id,is_default")
    .eq("account_id",input.accountId).order("is_default",{ascending:false}).order("created_at",{ascending:true}).limit(2);
  if(numberError) throw new Error("Broadcast reply lookup failed");
  const rows=(numbers??[]) as Array<{id:string;is_default:boolean}>;
  const defaultId=rows[0]&&(rows[0].is_default||rows.length===1) ? rows[0].id : null;
  const ids=[numberId??defaultId].filter((id):id is string=>Boolean(id));
  const legacy=numberId===null||numberId===defaultId;
  const since=new Date(Date.now()-BROADCAST_REPLY_WINDOW_MS).toISOString();
  const latest=async(match:(q:ReturnType<Db["from"]>)=>ReturnType<Db["from"]>,statuses:string[])=>{
    const {data,error}=await match(db.from("broadcast_recipients")
      .select("id,sent_at,broadcasts!inner(account_id)").eq("contact_id",input.contactId)
      .eq("broadcasts.account_id",input.accountId).eq("broadcasts.channel","whatsapp").in("status",statuses).gte("sent_at",since))
      .order("sent_at",{ascending:false}).limit(1);
    if(error) throw new Error("Broadcast reply lookup failed");
    return (data as Array<{id:string;sent_at:string|null}>|null)?.[0]??null;
  };
  // The one place that says which number sent a campaign (backlog 71 only reads the reply saved below).
  const newest=async(statuses:string[])=>[
    // Backlog 74: a person with a number of their own was sent to from that one, else from the campaign's.
    ids.length ? await latest(q=>q.in("whatsapp_config_id",ids),statuses) : null,
    ids.length ? await latest(q=>q.is("whatsapp_config_id",null).in("broadcasts.whatsapp_config_id",ids),statuses) : null,
    legacy ? await latest(q=>q.is("whatsapp_config_id",null).is("broadcasts.whatsapp_config_id",null),statuses) : null,
  ].filter((row):row is {id:string;sent_at:string|null}=>row!==null)
    .sort((a,b)=>Date.parse(b.sent_at??"")-Date.parse(a.sent_at??""))[0];
  const recipient=await newest(OPEN_RECIPIENT);
  if(!recipient) return false;
  if(routing) {
    // After the reply to a newer campaign, the next message still counts for an older one, as before, but gives nobody the chat.
    const mayAssign=(await newest([...OPEN_RECIPIENT,"replied"]))?.id===recipient.id;
    if(await saveCampaignReply({accountId:input.accountId,contactId:input.contactId,recipientId:recipient.id,messageId:input.messageId,mayAssign})) return mayAssign;
    // Another worker with this same message was first: decide what it decided.
    return (await savedCampaignReply(input))?.mayAssign??false;
  }
  const reply=await db.from("broadcast_recipients").update({status:"replied",replied_at:new Date().toISOString()})
    .eq("id",recipient.id).in("status",OPEN_RECIPIENT);
  if(reply.error) throw new Error("Broadcast reply update failed");
  return false;
}

/** Cancels the contact's active flow runs after a STOP. Idempotent on a retried job. */
async function endRunsOnOptOut(db:Db,input:Pick<MessageInput,"accountId"|"contactId">): Promise<void> {
  const {error}=await db.from("flow_runs").update({status:"cancelled",ended_at:new Date().toISOString(),end_reason:"contact_opted_out",wait_until:null})
    .eq("account_id",input.accountId).eq("contact_id",input.contactId).eq("status","active");
  if(error) throw new Error("Flow run opt-out update failed");
}

/** v2.3-g: ends this Messenger chat's waiting flow run while nothing may answer there, so it does not go on when that is allowed again. */
async function endMessengerRuns(db:Db,input:Pick<MessageInput,"accountId"|"conversationId">): Promise<void> {
  const {error}=await db.from("flow_runs").update({status:"cancelled",ended_at:new Date().toISOString(),end_reason:"channel_off",wait_until:null})
    .eq("account_id",input.accountId).eq("conversation_id",input.conversationId).eq("status","active");
  if(error) throw new Error("Flow run update failed");
}

/** A04 249: a message the customer edited into a stop word (inbox/message-edit.ts). What a STOP records, without its answer. Repeats safely. */
export async function recordEditedStop(channel:"whatsapp"|"instagram",accountId:string,contactId:string): Promise<void> {
  if(channel==="instagram") return recordInstagramStop({accountId,contactId});
  const db=createAdminClient({accountId,role:"owner"});
  if(whatsappConsentSettingsEnabled()&&(await workerWhatsAppConsentSettings(accountId)).all_channels) await applyConsentAllChannels(accountId,contactId,"opted_out","whatsapp");
  else await applyConsentKeyword(db,accountId,contactId);
  await endRunsOnOptOut(db,{accountId,contactId});
}

const MEDIA_TYPES=new Set(["image","video","document","audio"]);

/** The submitted form an inbound interactive message carries, if any. */
async function submittedForm(db:ReturnType<typeof createAdminClient>,input:MessageInput): Promise<InboundFormPayload|null> {
  if(input.contentType!=="interactive"||input.interactiveReplyId) return null;
  const {data,error}=await db.from("messages").select("interactive_payload")
    .eq("account_id",input.accountId).eq("id",input.messageId).maybeSingle();
  if(error) throw new Error("Inbound message lookup failed");
  const form=((data as {interactive_payload:unknown}|null)?.interactive_payload as {form?:InboundFormPayload}|null)?.form;
  return form&&typeof form==="object"&&form.answers&&typeof form.answers==="object" ? form : null;
}

/** The cart an inbound order message carries (stored by ingest), if any. */
async function cartOrder(db:ReturnType<typeof createAdminClient>,input:MessageInput): Promise<OrderMessagePayload|null> {
  if(input.contentType!=="interactive"||input.interactiveReplyId) return null;
  const {data,error}=await db.from("messages").select("interactive_payload")
    .eq("account_id",input.accountId).eq("id",input.messageId).maybeSingle();
  if(error) throw new Error("Inbound message lookup failed");
  return asOrderMessagePayload(((data as {interactive_payload:unknown}|null)?.interactive_payload as {order?:unknown}|null)?.order);
}

/**
 * The inbound as the flow engine sees it. Photos, locations and address
 * forms are re-read from the stored message, so queued jobs keep their
 * original payload shape.
 */
async function flowMessage(db:ReturnType<typeof createAdminClient>,input:MessageInput,text:string): Promise<ParsedInbound> {
  return {...await flowMessageBody(db,input,text),...flowReferral(input)};
}

async function flowMessageBody(db:ReturnType<typeof createAdminClient>,input:MessageInput,text:string): Promise<ParsedInbound> {
  const meta_message_id=input.metaMessageId;
  if(input.interactiveReplyId) {
    const context_template=await repliedTemplate(db,input);
    return {kind:"interactive_reply",reply_id:input.interactiveReplyId,reply_title:text,meta_message_id,...(context_template?{context_template}:{})};
  }
  if(!MEDIA_TYPES.has(input.contentType)&&input.contentType!=="location"&&input.contentType!=="interactive")
    return {kind:"text",text,meta_message_id,...(input.aiButtonTap ? {tap:true as const} : {})};
  const {data,error}=await db.from("messages").select("media_url,media_type,interactive_payload")
    .eq("account_id",input.accountId).eq("id",input.messageId).maybeSingle();
  if(error) throw new Error("Inbound message lookup failed");
  const row=data as {media_url:string|null;media_type:string|null;interactive_payload:unknown}|null;
  const structured=row?.interactive_payload as Partial<{location:{latitude:number;longitude:number;name?:string;address?:string};address:Record<string,string>;form:InboundFormPayload;order:unknown}>|null|undefined;
  if(MEDIA_TYPES.has(input.contentType)&&row?.media_url) {
    return {kind:"media",media_type:input.contentType as "image"|"video"|"document"|"audio",url:row.media_url,caption:text,meta_message_id};
  }
  if(input.contentType==="location"&&structured?.location) return {kind:"location",...structured.location,meta_message_id};
  if(input.contentType==="interactive"&&structured?.address) return {kind:"address",values:structured.address,meta_message_id};
  const order=input.contentType==="interactive" ? asOrderMessagePayload(structured?.order) : null;
  if(order) return {kind:"order",summary:text,vars:orderFlowVars(order),meta_message_id};
  if(input.contentType==="interactive"&&structured?.form) {
    const f=structured.form;
    return {kind:"form",form_id:f.form_id,answers:f.answers??{},summary:text,trusted:f.trusted===true,
      flow_run_id:f.flow_run_id??null,node_key:f.node_key??null,meta_message_id};
  }
  return {kind:"text",text,meta_message_id};
}

const sameTitle=(a:string,b:string):boolean=>a.normalize("NFC").trim().toLowerCase()===b.normalize("NFC").trim().toLowerCase();

/**
 * left-e: a website chat message as the flow engine sees it. A tapped chip arrives as ordinary visitor text; when
 * the newest team or bot message before it is a flow's buttons and one title is that text, it becomes that button's
 * reply. The id always comes from our stored row, never from the visitor.
 */
async function webchatFlowMessage(db:ReturnType<typeof createAdminClient>,input:MessageInput,text:string): Promise<ParsedInbound> {
  const message=await flowMessage(db,input,text);
  if(message.kind!=="text"||!text.trim()) return message;
  const [last]=await withTenant({accountId:input.accountId,role:"owner"},(tx)=>tx.$queryRaw<{sender_type:string;interactive_payload:unknown}[]>`
    SELECT m.sender_type,m.interactive_payload FROM messages m
      JOIN messages i ON i.account_id=m.account_id AND i.id=${input.messageId}::uuid AND i.conversation_id=m.conversation_id
    WHERE m.account_id=${input.accountId}::uuid AND m.conversation_id=${input.conversationId}::uuid
      AND m.sender_type IN ('agent','bot') AND m.created_at<i.created_at
      -- An AI answer between a menu and its tap is skipped while a run still waits on that menu (fallback "answer with AI").
      AND NOT (m.ai_generated AND EXISTS (SELECT 1 FROM flow_runs r JOIN messages p ON p.account_id=r.account_id AND p.conversation_id=r.conversation_id
        AND starts_with(p.message_id,'flow:'||r.id::text||':'||r.current_node_key||':') AND p.interactive_payload->'buttons' IS NOT NULL
        WHERE r.account_id=m.account_id AND r.conversation_id=m.conversation_id AND r.status='active' AND r.run_kind<>'event'))
    ORDER BY m.created_at DESC,m.id DESC LIMIT 1`,getWorkerPrisma());
  const payload=last?.sender_type==="bot" ? last.interactive_payload as {wc?:{flow?:unknown};buttons?:unknown}|null : null;
  if(payload?.wc?.flow!==true||!Array.isArray(payload.buttons)) return message;
  const button=(payload.buttons as {id?:unknown;title?:unknown}[]).find((b)=>typeof b?.id==="string"&&typeof b.title==="string"&&sameTitle(b.title,text));
  return button ? {kind:"interactive_reply",reply_id:button.id as string,reply_title:text,meta_message_id:input.metaMessageId} : message;
}

/** The template a quick-reply tap answers: Meta sends the tap as a reply to that template message. */
async function repliedTemplate(db:ReturnType<typeof createAdminClient>,input:MessageInput): Promise<string|undefined> {
  const {data:tap,error}=await db.from("messages").select("reply_to_message_id")
    .eq("account_id",input.accountId).eq("id",input.messageId).maybeSingle();
  if(error) throw new Error("Inbound message lookup failed");
  const parent=(tap as {reply_to_message_id:string|null}|null)?.reply_to_message_id;
  if(!parent) {
    // Broadcast sends are recorded on their recipient row, not as messages.
    if(!input.contextMetaId) return undefined;
    const {data:recipients,error:recipientError}=await db.from("broadcast_recipients").select("id,variant_id,broadcasts!inner(account_id,template_name)")
      .eq("whatsapp_message_id",input.contextMetaId).eq("broadcasts.account_id",input.accountId).limit(1);
    if(recipientError) throw new Error("Broadcast reply lookup failed");
    const recipient=(recipients as Array<{id:string;variant_id?:string|null;broadcasts:{template_name:string|null}|Array<{template_name:string|null}>}>|null)?.[0];
    // An A/B campaign: the tap answers this person's own version.
    if(recipient?.variant_id) return recipientTemplateName(input.accountId,recipient.id);
    const broadcast=recipient?.broadcasts;
    const name=Array.isArray(broadcast)?broadcast[0]?.template_name:broadcast?.template_name;
    return name||undefined;
  }
  const {data:sent,error:sentError}=await db.from("messages").select("content_type,template_name")
    .eq("account_id",input.accountId).eq("id",parent).maybeSingle();
  if(sentError) throw new Error("Replied message lookup failed");
  const row=sent as {content_type:string;template_name:string|null}|null;
  return row?.content_type==="template"&&row.template_name ? row.template_name : undefined;
}

type MessageTrigger="new_contact_created"|"first_inbound_message"|"new_message_received"|"keyword_match"|"interactive_reply"|"ad_click";

const adReferral=(input:MessageInput)=>input.adReferral?.sourceType==="ad" ? input.adReferral : undefined;

/** The triggers of who wrote and where from, whatever the message says. A click-to-WhatsApp ad runs ahead of the first-message trigger. */
function arrivalTriggers(input:MessageInput): MessageTrigger[] {
  return [...(adReferral(input) ? ["ad_click" as const] : []),...(input.isFirstInboundMessage ? ["first_inbound_message" as const] : []),
    ...(input.wasContactCreated ? ["new_contact_created" as const] : [])];
}

/** Each trigger in its own stage; true when an automation matched. */
async function runAutomations(input:MessageInput,text:string,triggers:MessageTrigger[],stage:Stage): Promise<boolean> {
  const ad=adReferral(input);
  let automationMatched=false;
  for(const triggerType of triggers) {
    const matched=await stage(`automation:${triggerType}`,()=>runAutomationsForTrigger({
      accountId:input.accountId,channel:"whatsapp",triggerType,contactId:input.contactId,
      context:{message_text:text,conversation_id:input.conversationId,interactive_reply_id:input.interactiveReplyId??undefined,
        ...(triggerType==="ad_click"&&ad ? {ad_id:ad.sourceId??""} : {})},
    }));
    // Older completed stages persisted null; their dispatch decision is
    // unknown, so do not introduce a second responder during replay.
    automationMatched=automationMatched||matched!==false;
  }
  return automationMatched;
}

/** Quick-reply actions, flows, automations and the AI fallback, in that order. */
/** 'deferred' when the AI answers later in its burst job; 'transcribing' when a voice note's follow-up job decides (v1.5-b). */
async function respondAutomatically(db:ReturnType<typeof createAdminClient>,input:MessageInput,text:string,stage:Stage,isForm=false,campaignReply=false): Promise<false|"deferred"|"transcribing"> {
    const explicit=await stage("quick_reply_action",()=>dispatchQuickReplyAction(db,input));
    // v1.5-d: a tap on a message the AI sent goes back to the AI as typed text, unless something below takes it first.
    const aiTap=!explicit.handled&&await isAiTap(db,input);
    // The stored-message reads run before the flow stage claims its checkpoint: a DB blip there
    // sent nothing, so the job retries instead of ending every later stage as uncertain.
    // The AI's own buttons are text for the flows too; a button of an allowed message still starts the flow made for it.
    const message=explicit.handled ? null : aiTap&&isOwnAiReplyId(input.interactiveReplyId)
      ? {kind:"text" as const,text,meta_message_id:input.metaMessageId,tap:true as const} : await flowMessage(db,input,text);
    // Backlog 71: a campaign set to "directly" gives the chat to a person, and nothing below answers this message. A button with its
    // own action or flow, a form and an order come first; the lifecycle then gives the chat. Local and transactional: no checkpoint.
    if(campaignReply&&message&&!isForm&&!await buttonStartsFlow(db,input,message)&&await giveDirectly({accountId:input.accountId,
      contactId:input.contactId,conversationId:input.conversationId,messageId:input.messageId,replyId:input.interactiveReplyId})) return false;
    const flow=!message ? {consumed:true,outcome:undefined} : await stage("flow",()=>dispatchInboundToFlows({
      accountId:input.accountId,userId:input.userId,contactId:input.contactId,conversationId:input.conversationId,
      message,
      isFirstInboundMessage:input.isFirstInboundMessage,
      isNewContact:input.wasContactCreated===true,
    }));
    const replied=flow.consumed ? false : await stage("reply_resume",()=>resumeAwaitingReply({
      accountId:input.accountId,contactId:input.contactId,channel:"whatsapp",reserveMenuTextForAi:input.contentType==="text"||aiTap,context:{message_text:text,conversation_id:input.conversationId,interactive_reply_id:aiTap ? undefined : input.interactiveReplyId??undefined},
    }));
    const consumed=flow.consumed||replied;
    const triggers: MessageTrigger[]=[];
    if(!consumed) {
      // A form summary is not typed text, so it never matches keywords.
      triggers.push("new_message_received",...(isForm ? [] : ["keyword_match" as const]));
      if(input.interactiveReplyId) triggers.push("interactive_reply");
    }
    const aiFallback=flow.outcome==="ai_fallback"||replied==="ai_fallback";
    if(!explicit.handled&&!aiFallback) triggers.unshift(...arrivalTriggers(input));
    const automationMatched=await runAutomations(input,text,triggers,stage);
    // The AI waits a few seconds for the rest of a burst ("deferred"): its job then answers once,
    // and takes over the away message for this inbound.
    if((aiFallback||(!consumed&&!automationMatched))&&(aiTap||(!input.interactiveReplyId&&input.contentType==="text"))&&text.trim()) return (await stage("ai_reply",()=>dispatchInboundToAiReply({
      accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
      configOwnerUserId:input.userId,inboundMessageId:input.metaMessageId,inboundRowId:input.messageId,
      routingChecked:true,requireHandoffOnUnavailable:aiFallback,waitForBurst:true,
    })))==="deferred" ? "deferred" : false;
    if((aiFallback||(!consumed&&!automationMatched))&&await voiceFollowUpStage(input,stage,aiFallback)) return "transcribing";
    // A photo, voice note or location the AI cannot read: logged in the AI activity log, never answered.
    if((aiFallback||(!consumed&&!automationMatched))&&!input.interactiveReplyId&&UNREADABLE_FOR_AI.has(input.contentType)) await stage("ai_media_skip",()=>recordUnreadableInbound({
      accountId:input.accountId,conversationId:input.conversationId,contactId:input.contactId,
      configOwnerUserId:input.userId,inboundMessageId:input.metaMessageId,
    }));
    return false;
}
