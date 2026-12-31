import { NextResponse } from 'next/server'
import { createClient } from '@/lib/data/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import {
  sendMessageToConversation,
  validateSendMessageParams,
  definiteMetaCode,
  keyedRefusalStatus,
  SendMessageError,
  type SendMessageParams,
} from '@/lib/whatsapp/send-message'
import { getT } from '@/lib/i18n/translate'
import { randomUUID } from 'node:crypto'
import { FormSendError, sendForm } from '@/lib/whatsapp/forms/send'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { UncertainDispatchError } from '@/lib/jobs/dispatch'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import { NoNumberError } from '@/lib/whatsapp/numbers'
import { loadPickableNumbers, loadSenderConfig, numberErrorText, pickDefaultNumber } from '@/lib/whatsapp/sender-config'
import { allowsConversation, allowsNumber, channelAccessFor } from '@/lib/inbox/channel-access'
import { composerToolsEnabled } from '@/lib/inbox/composer-tools'
import { claimOnAgentReply } from '@/lib/inbox/lifecycle'
import { customerNameTextLimit } from '@/lib/inbox/customer-name'
import { teamToolsEnabled } from '@/lib/inbox/team-tools'
import { getCustomerName } from '@/lib/settings/member-preferences'
import { forwardEnabled } from '@/lib/inbox/chat-tools-flag'
import { ForwardError, loadForwardContent } from '@/lib/inbox/forward-source'
import {
  claimSendRequest, findSendRequest, noteSendConversation, recordedSendAnswer, settleSendRequest,
  type SendRequestClaim, type StoredAnswer,
} from '@/lib/inbox/send-requests'
import { MediaLibraryError } from '@/lib/inbox/media-library'
import { assertReplyMediaSendable } from '@/lib/inbox/quick-reply-media'
import { quickReplyMediaEnabled } from '@/lib/inbox/quick-reply-media-flag'
import { instagramConfig } from '@/lib/instagram/config'
import { InstagramError } from '@/lib/instagram/errors'
import { instagramErrorResponse, NO_STORE } from '@/lib/instagram/http'
import { recordSuggestionUse } from '@/lib/ai/assist/suggestions'
import { logAiEvent } from '@/lib/ai/log'
import { manualReplyBlock } from '@/lib/platform/lifecycle'
import { demoNotSentResponse, storeDemoReply } from '@/lib/platform/demo'
import { logContactActivity } from '@/lib/contacts/profile'
import { webchatEnabled } from '@/lib/webchat/config'
import { messengerEnabled } from '@/lib/messenger/config'
import { MessengerError } from '@/lib/messenger/errors'
import { extraSendParams } from '@/lib/whatsapp/extras-send'
import { TEMPLATE_REFUSALS, templateSendRefusalFor } from '@/lib/whatsapp/template-team-gate'

const t = getT('Api')
const tForm = getT('Validation.formSend')
const tIg = getT('Api.instagram')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The dashboard's outbound-send endpoint. It owns auth, per-user rate
// limiting, and the two ways the UI targets a thread — an existing
// `conversation_id` (inbox) or a `contact_id` (Contact detail →
// find-or-create the conversation). The actual Meta plumbing (validate
// → send → persist → pause flows) lives in the shared
// `sendMessageToConversation` core, which the public `/api/v1/messages`
// endpoint reuses. This route is a thin adapter: resolve the
// conversation, delegate, then map `SendMessageError` back onto the
// dashboard's internal shape: `{ error, code, meta_code? }`. `code` is our machine code;
// `meta_code` (a number) is there only when Meta definitely refused the message, so its
// absence on a `meta_error` means the outcome is unclear (v1.3-l).
//
// Optional `client_request_id` (UUID): a repeat by the same member is answered from the first
// try and never sends again (src/lib/inbox/send-requests.ts). Without it nothing changes.
export async function POST(request: Request) {
  const keyed: { claim: SendRequestClaim | null } = { claim: null }
  const response = await handleSend(request, keyed)
  if (keyed.claim) await settleSendRequest(keyed.claim, response)
  return response
}

/** The send itself. Sets `keyed.claim` once this request owns its client_request_id. */
async function handleSend(request: Request, keyed: { claim: SendRequestClaim | null }) {
  try {
    // Requires the 'agent' role, matching both `canSendMessages` and the
    // `messages_modify` RLS policy (migration 017).
    //
    // Resolving `account_id` off the profile — which any 'viewer' has —
    // was previously the only gate. RLS did block the message INSERT, but
    // the send core calls Meta BEFORE it persists, so a viewer's request
    // still delivered a real WhatsApp message to the customer and merely
    // failed to record it (surfacing as "sent to Meta but failed to save
    // to DB"). RLS can't un-send that, so the role check belongs here.
    const { db, accountId, userId, role } = await requireRole('agent')

    // Before the limit and the support block, which would read as "not sent": a repeated
    // client_request_id is answered from its first try. It sends nothing, so it uses no send budget.
    let body = await request.json()
    const known = await findSendRequest({ accountId, userId }, body)
    if (known) return known.unstored ? await storeUnsavedMessage(db, { accountId, userId, role }, body, known) : known.answer

    // Per-user rate limit. Bucket key is scoped to this route so
    // `/broadcast` has an independent budget.
    const limit = await checkRateLimit(`send:${userId}`, RATE_LIMITS.send)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    // A platform admin may block manual replies for a workspace (abuse). Billing or admin
    // suspension alone never refuses a manual reply; inbound messages are never affected.
    const block = await manualReplyBlock({ accountId, userId, role })
    if (block === 'blocked') {
      return NextResponse.json(
        { error: t('send.manualBlocked'), code: 'workspace_manual_blocked' },
        { status: 403 }
      )
    }

    // Before anything is stored or sent. After the limit and the block, so those answers use up no id.
    const claimed = await claimSendRequest({ accountId, userId }, body)
    if (claimed && 'answer' in claimed) return claimed.answer
    keyed.claim = claimed?.claim ?? null
    // Also the key of the provider call's own intent; per member, so two members' ids never meet.
    const requestKey = keyed.claim ? `${userId}:${keyed.claim.requestId}` : undefined
    // The demo workspace never sends: a text reply is only stored and shown, anything else is refused.
    if (block === 'demo') return await demoReply({ accountId, userId, role }, body)
    // A01: { conversation_id, forward_message_id } sends a stored message to another WhatsApp chat. What is sent is read
    // from that message, as this member may see it; every other field the browser gave is dropped.
    const forwarding = body?.forward_message_id !== undefined
    if (forwarding) {
      if (!forwardEnabled()) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404 })
      if (typeof body.conversation_id !== 'string' || !UUID.test(body.conversation_id))
        return NextResponse.json({ error: t('send.idsRequired') }, { status: 400 })
      try {
        body = { conversation_id: body.conversation_id, ...(await loadForwardContent({ accountId, userId, role }, body.forward_message_id)) }
      } catch (err) {
        if (err instanceof ForwardError) return NextResponse.json({ error: err.code, code: err.code }, { status: err.status })
        throw err
      }
    }
    const {
      // `conversation_id` targets an existing thread (inbox). `contact_id`
      // lets a caller initiate from a contact that may have no conversation
      // yet (Contact detail → Send template) — we find-or-create one below.
      conversation_id: conversationIdInput,
      contact_id,
      // contact_id path only: the number to send from (whatsapp_config.id);
      // omitted means the workspace default, as before multi-number.
      whatsapp_config_id: whatsappConfigIdInput,
      message_type,
      content_text,
      media_url,
      template_name,
      template_language,
      template_message_params,
      interactive_payload,
      // message_type 'location' (WhatsApp only): { latitude, longitude, name?, address? }
      location,
      // text on WhatsApp only: exactly `true` asks for a preview of the first link (INBOX_COMPOSER_TOOLS_ENABLED)
      link_preview,
    } = body
    // INBOX_WHATSAPP_EXTRAS_ENABLED, WhatsApp only (extras-send.ts): message_type 'contacts' with `contacts`, 'sticker' with
    // `media_url` (a WebP file in our storage), and `voice: true` on an audio message that was recorded in the inbox.
    // A text that started as an AI suggested reply (inserted into the composer
    // by staff). Only used to record the suggestion after the send.
    const aiSuggestionId = aiSuggestionIdOf(body)

    // A WhatsApp form goes to an open conversation only (it needs the
    // 24-hour window), through the shared form sender.
    if (message_type === 'form') {
      return await sendFormMessage({ accountId, userId, role, body })
    }

    // A saved Instagram card/button template: only into an existing Instagram
    // conversation of this workspace (the row decides the channel, never the client).
    if (message_type === 'ig_template') {
      if (!conversationIdInput) return NextResponse.json({ error: t('send.idsRequired') }, { status: 400 })
      const { data, error: convError } = await db
        .from('conversations')
        .select('id,channel')
        .eq('id', conversationIdInput)
        .eq('account_id', accountId)
        .single()
      if (convError || !data) return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
      if ((data as { channel?: string | null }).channel !== 'instagram') return instagramErrorResponse('channel_not_supported')
      return await sendInstagramMessage({ accountId, userId, role, conversationId: data.id, body, aiSuggestionId: null, requestKey })
    }

    if ((!conversationIdInput && !contact_id) || !message_type) {
      return NextResponse.json(
        {
          error:
            t('send.idsRequired'),
        },
        { status: 400 }
      )
    }

    // Validate the message shape up front — before the contact_id path
    // finds-or-creates a conversation — so an invalid payload 400s
    // without leaving an orphan empty conversation behind.
    try {
      validateSendMessageParams({
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        templateName: template_name,
        interactivePayload: interactive_payload,
        templateMessageParams: template_message_params,
        location,
      })
    } catch (err) {
      if (err instanceof SendMessageError) {
        return NextResponse.json(refusalBody(err), { status: err.status })
      }
      throw err
    }

    // A03 (235): the name customers see above a text this member wrote, read here and never from the browser. Asked for only
    // once the chat is known to be a WhatsApp one, and before a chat is opened. A forwarded text is not theirs: no name.
    let senderName = null as string | null
    const nameRefusal = async () => {
      if (message_type !== 'text' || forwarding || typeof content_text !== 'string' || !teamToolsEnabled()) return null
      senderName = (await getCustomerName({ accountId, userId, role })).sent_name
      const max = customerNameTextLimit(senderName)
      if (!senderName || content_text.length <= max) return null
      return NextResponse.json({ error: t('send.tooLongWithName', { max }), code: 'text_too_long_with_name', max_length: max }, { status: 400 })
    }

    // Cards and stickers need the open chat, so they never start a conversation.
    if (!conversationIdInput && (message_type === 'contacts' || message_type === 'sticker')) {
      return NextResponse.json({ error: t('send.idsRequired') }, { status: 400 })
    }

    // S12: a saved reply's file must still be in this workspace's media library.
    if (media_url && !forwarding && quickReplyMediaEnabled()) {
      try {
        await assertReplyMediaSendable({ accountId, userId, role }, media_url)
      } catch (err) {
        if (err instanceof MediaLibraryError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
        throw err
      }
    }

    // v3.1-d: a template limited to other teams, or being deleted, is refused before a conversation is opened or anything is sent.
    if (message_type === 'template') {
      const refusal = await templateSendRefusalFor({ accountId, userId, role },
        { name: String(template_name), language: template_language ? String(template_language) : null })
      if (refusal) {
        const { code, status } = TEMPLATE_REFUSALS[refusal]
        return NextResponse.json({ error: t(`templates.organise.${refusal}`), code }, { status })
      }
    }

    // Resolve the target conversation. With `conversation_id` we load the
    // existing thread; with `contact_id` we find-or-create one for the
    // contact so a business-initiated template send (Contact detail view)
    // reuses the shared send core below.
    let conversationId: string | null = null

    if (conversationIdInput) {
      const { data, error: convError } = await db
        .from('conversations')
        .select('id,channel')
        .eq('id', conversationIdInput)
        .eq('account_id', accountId)
        .single()

      if (convError || !data) {
        return NextResponse.json(
          { error: t('common.conversationNotFound') },
          { status: 404 }
        )
      }
      if (forwarding && (data as { channel?: string | null }).channel !== 'whatsapp')
        return NextResponse.json({ error: 'forward_target_unsupported', code: 'forward_target_unsupported' }, { status: 409 })
      // The channel comes from the conversation row, never from the client.
      if ((data as { channel?: string | null }).channel === 'instagram') {
        return await sendInstagramMessage({ accountId, userId, role, conversationId: data.id, body, aiSuggestionId, requestKey })
      }
      // v1.2-w3: a website chat, only while the switch is on (off: it falls through to the
      // WhatsApp core, which refuses it as before).
      if ((data as { channel?: string | null }).channel === 'webchat' && webchatEnabled()) {
        return await sendWebchatMessage({ accountId, userId, role, conversationId: data.id, body })
      }
      // v2.3-f: a Messenger chat, only while the switch is on (off: the WhatsApp core refuses it, as a website chat).
      if ((data as { channel?: string | null }).channel === 'messenger' && messengerEnabled()) {
        return sendMessengerMessage({ accountId, userId, role, conversationId: data.id, body })
      }
      const refused = await nameRefusal()
      if (refused) return refused
      conversationId = data.id
    } else {
      // contact_id path: verify the contact is in this account first so a
      // caller can't open a conversation against someone else's contact.
      const { data: contactRow, error: contactErr } = await db
        .from('contacts')
        .select('id')
        .eq('id', contact_id)
        .eq('account_id', accountId)
        .maybeSingle()

      if (contactErr || !contactRow) {
        return NextResponse.json(
          { error: t('send.contactNotFound') },
          { status: 404 }
        )
      }

      // A contact has one conversation per number: resolve the sending
      // number first so the thread (and the reply number) are the right ones.
      let numberId: string
      try {
        const requested = typeof whatsappConfigIdInput === 'string' && whatsappConfigIdInput ? whatsappConfigIdInput : null
        numberId = (await loadSenderConfig(db, accountId, requested)).id
        // Per-channel team access: a member limited to other numbers cannot open a chat on this one.
        if (!allowsNumber(await channelAccessFor({ accountId, userId, role }), numberId)) throw new NoNumberError('not_found')
      } catch (err) {
        if (err instanceof NoNumberError) {
          return NextResponse.json(
            { error: numberErrorText(err), code: `whatsapp_number_${err.reason}` },
            { status: err.reason === 'disconnected' ? 409 : err.reason === 'not_found' ? 404 : 400 }
          )
        }
        throw err
      }

      const refused = await nameRefusal()
      if (refused) return refused

      const resolved = await findOrCreateConversation(
        db,
        accountId,
        userId,
        contact_id,
        numberId
      )
      if (!resolved) {
        return NextResponse.json(
          { error: t('send.openConversationFailed') },
          { status: 500 }
        )
      }
      conversationId = resolved
      if (keyed.claim) await noteSendConversation(keyed.claim, resolved)
    }

    if (!conversationId) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 }
      )
    }

    // Delegate to the shared send core (validates, sends to Meta with
    // phone-variant retry, persists, pauses active flow runs). Its
    // `SendMessageError` carries a machine code + HTTP status; the
    // dashboard maps it to the internal `{ error }` shape.
    try {
      const extras = await extraSendParams({ accountId, userId, role }, body)
      const result = await sendMessageToConversation(db, accountId, {
        ...whatsappParams(body),
        conversationId,
        ...(link_preview === true && composerToolsEnabled() ? { linkPreview: true } : {}),
        ...extras,
        senderId: userId,
        ...(senderName ? { senderName } : {}),
        requestKey,
      })
      // The replying member takes an unassigned conversation. Best effort:
      // the message is already sent, so a failure here must not fail the send.
      await claimOnAgentReply({ accountId, userId, role }, conversationId).catch(() =>
        console.error('[send] conversation claim failed')
      )
      if (aiSuggestionId && message_type === 'text') {
        await noteSuggestionUse({ accountId, userId, role }, aiSuggestionId, conversationId, result.messageId, content_text)
      }
      // A template started from the contact profile goes on its timeline
      // (the template's name only). Best effort: the message is already sent.
      if (message_type === 'template' && typeof contact_id === 'string' && !conversationIdInput) {
        await logContactActivity({ accountId, userId, role }, contact_id, 'template_sent', {
          template: typeof template_name === 'string' ? template_name.slice(0, 512) : null,
        }).catch(() => console.error('[send] contact timeline row failed'))
      }

      return NextResponse.json({
        success: true,
        message_id: result.messageId,
        whatsapp_message_id: result.whatsappMessageId,
      })
    } catch (err) {
      if (err instanceof SendMessageError) {
        return NextResponse.json(
          refusalBody(err),
          { status: err.status }
        )
      }
      throw err
    }
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    // Class name only: provider errors can echo message text or tokens.
    console.error('Error in WhatsApp send POST:', error instanceof Error ? error.name : typeof error)
    return toErrorResponse(error)
  }
}

/** The message fields of a send body, for the WhatsApp core. */
function whatsappParams(body: Record<string, unknown>): Omit<SendMessageParams, 'conversationId'> {
  return {
    messageType: body.message_type,
    contentText: body.content_text,
    mediaUrl: body.media_url,
    filename: body.filename,
    templateName: body.template_name,
    templateLanguage: body.template_language,
    templateParams: body.template_params,
    templateMessageParams: body.template_message_params,
    interactivePayload: body.interactive_payload,
    location: body.location,
    replyToMessageId: body.reply_to_message_id,
  } as Omit<SendMessageParams, 'conversationId'>
}

/**
 * The first try reached the customer but its message was never saved: saves it from the repeated body (the same one, by
 * its hash), so the team sees it in the chat. Sends nothing. If that fails, the answer is still "sent", without our message id.
 */
async function storeUnsavedMessage(db: SendDb, member: Parameters<typeof demoReply>[0], body: Record<string, unknown>, known: StoredAnswer) {
  const { claim, conversationId, requestKey } = known.unstored!
  try {
    // A forwarded message: what was sent is in the message it was read from.
    const content = body.forward_message_id === undefined ? body : { ...(await loadForwardContent(member, body.forward_message_id)) }
    // The name above a text its member wrote, as the first try sent it.
    const senderName = content === body && body.message_type === 'text' && teamToolsEnabled() ? (await getCustomerName(member)).sent_name : null
    const { messageId, whatsappMessageId } = await sendMessageToConversation(db, member.accountId,
      { ...whatsappParams(content), ...(await extraSendParams(member, content)), ...(senderName ? { senderName } : {}),
        conversationId, senderId: member.userId, requestKey, recordOnly: true })
    return await recordedSendAnswer(claim, messageId, whatsappMessageId)
  } catch (error) {
    console.error('[send] sent message not saved:', error instanceof Error ? error.name : 'unknown')
    return known.answer
  }
}

/** The error body of a refused WhatsApp send. */
function refusalBody(err: SendMessageError) {
  return { error: err.message, code: err.code, ...(err.metaCode !== null ? { meta_code: err.metaCode } : {}) }
}

/**
 * The demo workspace (manualReplyBlock said 'demo'): a plain text reply in an existing conversation
 * is stored as sent and answered like a real send ({ success, message_id, whatsapp_message_id: null })
 * without any provider call; every other kind is refused with 403 'demo_workspace'.
 */
async function demoReply(
  member: { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' },
  body: Record<string, unknown> | null,
) {
  const text = body?.content_text
  if (body?.message_type !== 'text' || typeof body.conversation_id !== 'string' || !UUID.test(body.conversation_id)
    || typeof text !== 'string' || !text.trim() || text.length > 4096) return demoNotSentResponse()
  const replyTo = typeof body.reply_to_message_id === 'string' && UUID.test(body.reply_to_message_id) ? body.reply_to_message_id : null
  const stored = await storeDemoReply(member, { conversationId: body.conversation_id, text, replyToMessageId: replyTo })
  if (!stored) return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
  return NextResponse.json({ success: true, message_id: stored.messageId, whatsapp_message_id: null })
}

/**
 * `message_type: 'form'`: `{ conversation_id, form_id, content_text (body),
 * form_cta, form_header?, form_footer?, client_request_id? }`. The same
 * client_request_id never sends twice. Refusals (unpublished form, blocked
 * contact, closed window) come back as 4xx with a readable error.
 */
async function sendFormMessage(args: {
  accountId: string
  userId: string
  role: 'owner' | 'admin' | 'agent' | 'viewer'
  body: Record<string, unknown>
}) {
  const { body } = args
  const conversationId = typeof body.conversation_id === 'string' ? body.conversation_id : ''
  const formId = typeof body.form_id === 'string' ? body.form_id : ''
  if (!UUID.test(conversationId) || !UUID.test(formId)) {
    return NextResponse.json({ error: tForm('idsRequired') }, { status: 400 })
  }
  const requestId = typeof body.client_request_id === 'string' && UUID.test(body.client_request_id) ? body.client_request_id : randomUUID()
  const text = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : undefined)
  try {
    const result = await sendForm({
      accountId: args.accountId,
      userId: args.userId,
      role: args.role,
      sender: 'agent',
      conversationId,
      formId,
      cta: text('form_cta') ?? '',
      body: text('content_text') ?? '',
      header: text('form_header'),
      footer: text('form_footer'),
      intentKey: `form:inbox:${conversationId}:${requestId}`,
    })
    return NextResponse.json({ success: true, message_id: result.messageId, whatsapp_message_id: result.whatsappMessageId })
  } catch (err) {
    if (err instanceof FormSendError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
    if (err instanceof UncertainDispatchError) return NextResponse.json({ error: tForm('uncertain') }, { status: 409 })
    if (err instanceof MetaApiError)
      return NextResponse.json(refusalBody(new SendMessageError('meta_error', `Meta API error: ${err.message}`, 502, definiteMetaCode(err))), { status: 502 })
    throw err
  }
}

/**
 * An Instagram conversation (the row says so): text, image, audio, video, PDF
 * or a saved card/button template (ig_template + template_id) inside the
 * messaging window, through the Instagram composer sender.
 * Every other kind is channel_not_supported. A refusal stores nothing; an
 * ambiguous outcome leaves the row 'unknown' for a person to check.
 */
async function sendInstagramMessage(args: {
  accountId: string
  userId: string
  role: 'owner' | 'admin' | 'agent' | 'viewer'
  conversationId: string
  body: Record<string, unknown>
  aiSuggestionId?: string | null
  requestKey?: string
}) {
  if (!instagramConfig()) return instagramErrorResponse('instagram_not_enabled')
  const { body } = args
  // Loaded only for Instagram conversations, so the WhatsApp path's module graph is unchanged.
  const [{ ChannelUnavailableError }, { InstagramDeliveryUncertainError, InstagramSendRejectedError, sendInstagramFromComposer }] =
    await Promise.all([import('@/lib/channels/sender'), import('@/lib/instagram/composer-send')])
  try {
    const result = await sendInstagramFromComposer({
      accountId: args.accountId,
      userId: args.userId,
      conversationId: args.conversationId,
      messageType: body.message_type,
      contentText: body.content_text,
      mediaUrl: body.media_url,
      filename: body.filename,
      templateId: body.template_id,
      replyToMessageId: body.reply_to_message_id,
      requestKey: args.requestKey,
    })
    await claimOnAgentReply({ accountId: args.accountId, userId: args.userId, role: args.role }, args.conversationId).catch(() =>
      console.error('[send] conversation claim failed')
    )
    if (args.aiSuggestionId && body.message_type === 'text') {
      await noteSuggestionUse({ accountId: args.accountId, userId: args.userId, role: args.role },
        args.aiSuggestionId, args.conversationId, result.messageId, body.content_text)
    }
    return NextResponse.json({ success: true, message_id: result.messageId, provider_message_id: result.providerMessageId })
  } catch (err) {
    if (err instanceof InstagramError) return instagramErrorResponse(err.code)
    if (err instanceof ChannelUnavailableError) return instagramErrorResponse('channel_not_supported')
    if (err instanceof InstagramDeliveryUncertainError)
      return NextResponse.json({ error: err.code, message: tIg('delivery_uncertain'), message_id: err.messageId },
        { status: 409, headers: NO_STORE })
    if (err instanceof InstagramSendRejectedError) {
      // With a client_request_id the answer also says that this is a certain refusal.
      const metaCode = args.requestKey ? definiteMetaCode(err.reason) : null
      return NextResponse.json({ error: err.code, message: tIg('meta_error'), message_id: err.messageId, ...(metaCode !== null ? { meta_code: metaCode } : {}) },
        { status: args.requestKey ? keyedRefusalStatus(err.reason) : 502, headers: NO_STORE })
    }
    throw err
  }
}

/**
 * A website chat reply (v1.2-w3): text, an image (optional caption) or a PDF, stored as 'sent' with no
 * provider call (src/lib/webchat/composer-send.ts). A member whose channel access leaves out website
 * chat gets the same 404 as an unknown conversation. The client's channel is never read.
 */
async function sendWebchatMessage(args: {
  accountId: string
  userId: string
  role: 'owner' | 'admin' | 'agent' | 'viewer'
  conversationId: string
  body: Record<string, unknown>
}) {
  const member = { accountId: args.accountId, userId: args.userId, role: args.role }
  if (!allowsConversation(await channelAccessFor(member), { channel: 'webchat' }))
    return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
  // Loaded only for web chats, so the WhatsApp path's module graph is unchanged.
  const { WebchatSendError, sendWebchatFromComposer } = await import('@/lib/webchat/composer-send')
  const { body } = args
  try {
    const result = await sendWebchatFromComposer({
      accountId: args.accountId,
      userId: args.userId,
      conversationId: args.conversationId,
      messageType: body.message_type,
      contentText: body.content_text,
      mediaUrl: body.media_url,
      filename: body.filename,
      replyToMessageId: body.reply_to_message_id,
    })
    await claimOnAgentReply(member, args.conversationId).catch(() => console.error('[send] conversation claim failed'))
    return NextResponse.json({ success: true, message_id: result.messageId })
  } catch (err) {
    if (err instanceof WebchatSendError) {
      const message = err.code === 'not_found' ? t('common.conversationNotFound') : t(`webchat.${err.code}`)
      return NextResponse.json({ error: err.code, message }, { status: err.status })
    }
    throw err
  }
}

/**
 * A Messenger chat (v2.3-f): a text, or one photo, video, audio or file of this workspace's storage, in Messenger's reply window
 * (src/lib/messenger/composer-send.ts). `client_request_id` (a uuid per press on Send) never sends twice. Errors are
 * { error: <code>, message_id? }: with message_id the message is stored, as failed or (delivery_uncertain) as unknown.
 */
async function sendMessengerMessage(args: {
  accountId: string
  userId: string
  role: 'owner' | 'admin' | 'agent' | 'viewer'
  conversationId: string
  body: Record<string, unknown>
}) {
  const { conversationId, body, ...member } = args
  // Loaded only for Messenger chats, so the WhatsApp path's module graph is unchanged.
  const { sendMessengerFromComposer } = await import('@/lib/messenger/composer-send')
  try {
    const result = await sendMessengerFromComposer({
      member,
      conversationId,
      messageType: body.message_type,
      contentText: body.content_text,
      mediaUrl: body.media_url,
      replyToMessageId: body.reply_to_message_id,
      requestId: body.client_request_id,
    })
    await claimOnAgentReply(member, conversationId).catch(() => console.error('[send] conversation claim failed'))
    return NextResponse.json({ success: true, message_id: result.messageId, provider_message_id: result.providerMessageId })
  } catch (err) {
    if (!(err instanceof MessengerError)) throw err
    // A chat this member may not work on looks like one that does not exist.
    if (err.code === 'not_found') return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    return NextResponse.json({ error: err.code, ...(err.messageId ? { message_id: err.messageId } : {}) },
      { status: err.status, headers: NO_STORE })
  }
}

/** The optional `ai_suggestion_id` of a text send (a uuid), else null. */
function aiSuggestionIdOf(body: unknown): string | null {
  const value = (body as { ai_suggestion_id?: unknown } | null)?.ai_suggestion_id
  return typeof value === 'string' && UUID.test(value) ? value : null
}

/**
 * Records that a sent text used an AI suggested reply (accepted unchanged or
 * edited). Runs only after the message was sent and stored; best-effort in
 * its own transaction, so it never changes or fails the send. Only a reason
 * code is logged.
 */
async function noteSuggestionUse(
  member: { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' },
  suggestionId: string,
  conversationId: string,
  messageId: unknown,
  sentText: unknown,
): Promise<void> {
  if (typeof messageId !== 'string' || !UUID.test(messageId) || typeof sentText !== 'string') return
  try {
    await recordSuggestionUse(member, { suggestionId, conversationId, messageId, sentText })
  } catch (error) {
    logAiEvent({ feature: 'suggest', reason: 'suggestion_use_not_recorded', accountId: member.accountId, error })
  }
}

type SendDb = Awaited<ReturnType<typeof createClient>>

type ConversationRef = { id: string; whatsapp_config_id: string | null }

/** Query results as a list (a single-row result reads as a one-item list). */
function conversationRows(data: unknown): ConversationRef[] {
  return (Array.isArray(data) ? data : data ? [data] : []) as ConversationRef[]
}

/**
 * Return the contact's conversation on `numberId`, creating one if it
 * doesn't exist yet. A contact has one conversation per (contact, number),
 * as the webhook creates them; a legacy conversation with no number counts
 * for the workspace default, which is what it replies from. Never picks a
 * conversation on another number, and never fails because the contact has
 * several. Runs under the caller's RLS — the conversations_insert policy
 * requires account agent membership, which the caller already is.
 */
async function findOrCreateConversation(
  db: SendDb,
  accountId: string,
  userId: string,
  contactId: string,
  numberId: string,
): Promise<string | null> {
  const find = async (): Promise<string | null | undefined> => {
    const { data, error } = await db
      .from('conversations')
      .select('id,whatsapp_config_id')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      // An Instagram conversation (no number either) is never this contact's WhatsApp thread.
      .eq('channel', 'whatsapp')
      .order('created_at', { ascending: true })
      .limit(100)
    if (error) return undefined
    const rows = conversationRows(data)
    const onNumber = rows.find((row) => row.whatsapp_config_id === numberId)
    if (onNumber) return onNumber.id
    const legacy = rows.find((row) => !row.whatsapp_config_id)
    if (!legacy) return null
    // An unnumbered conversation replies from the default number.
    // Status and the cleared-token check, so a disconnected number is never the fallback.
    const numbers = await loadPickableNumbers(db, accountId)
    if (!numbers) return undefined
    const fallback = pickDefaultNumber(numbers)
    return fallback?.id === numberId ? legacy.id : null
  }

  const existing = await find()
  if (existing === undefined) {
    console.error('Error resolving conversation for contact send')
    return null
  }
  if (existing) return existing

  const { data: created, error } = await db
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: userId,
      contact_id: contactId,
      whatsapp_config_id: numberId,
    })
    .select('id')
    .single()

  if (error) {
    // A concurrent send or inbound message created it first.
    if (isUniqueViolation(error)) return (await find()) ?? null
    console.error('Error creating conversation for contact send:', error.code ?? 'unknown')
    return null
  }

  return created.id
}
