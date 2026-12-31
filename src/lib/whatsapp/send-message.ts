import { randomUUID } from 'node:crypto';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnceOrUncertain, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { providerMediaUrl } from '@/lib/storage/server';
import { assertInteractiveTargets, bindInteractiveActions } from './interactive-actions';
import { createInteractiveDelivery } from './interactive-delivery';
import { chooseTemplateRoute, MARKETING_ROUTE, markMessageRoute, sendTemplateRouted } from './marketing-route';
import { resolveTemplateMediaParams } from './template-media';
import { parseSendTimeParams } from './template-send-params';
import { buildSendComponents, type SendTimeParams } from './template-send-builder';
// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `DataClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import type { DataClient } from '@/lib/data/types';

import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendLocationMessage,
  sendContactsMessage,
  type MediaKind,
  type SendTemplateMessageArgs,
  MetaApiError,
} from '@/lib/whatsapp/meta-api';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { databaseAdmin } from '@/lib/flows/admin-client';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { assertNumberConnected, assertWhatsAppConversation, NoNumberError } from '@/lib/whatsapp/numbers';
import {
  assertTemplateOnNumber,
  loadSenderConfig,
  numberErrorText,
  TemplateNumberMismatchError,
} from '@/lib/whatsapp/sender-config';
import type { MessageTemplate } from '@/types';
import { apiKeepsOptOuts, marketingRefusal } from '@/lib/contacts/marketing-off';
import { templateFlowTokens } from '@/lib/whatsapp/forms/send';
import { apiSendMarker } from '@/lib/reports/message-log-config';
import { contactCardsText, type ContactCard } from '@/lib/whatsapp/contact-cards';
import { whatsappExtrasEnabled } from '@/lib/inbox/whatsapp-extras';
import { withCustomerName } from '@/lib/inbox/customer-name';
import { getSessionWindow } from '@/lib/inbox/session';
import { pauseForAgentReplyNow } from '@/lib/inbox/automation-pause';
import { parseSendLocation, type SendLocation } from './send-location';
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
} from '@/lib/whatsapp/template-body';

const tSend = getT('Validation.templateSend');
const tApi = getT('Api');

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  'location',
  ...MEDIA_KINDS,
] as const;

export { parseSendLocation, type SendLocation };

/**
 * From the inbox only, while INBOX_WHATSAPP_EXTRAS_ENABLED is on (A02). Not in VALID_MESSAGE_TYPES, which the public API
 * takes its own list from. The send route checks cards and files first (extras-send.ts).
 */
const EXTRA_MESSAGE_TYPES: readonly string[] = ['contacts', 'sticker'];


/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 *
 * `send_uncertain` (409): Meta's answer to a template on the marketing route, or to any send with a requestKey, was lost.
 * The send is listed under Needs review and nothing is sent again.
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  /** Meta's error code, only when Meta definitely refused the message (a 4xx answer). */
  readonly metaCode: number | null;
  constructor(code: string, message: string, status: number, metaCode: number | null = null) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
    this.metaCode = metaCode;
  }
}

/** Meta's code when its answer is a definite refusal (4xx); null when the message may have gone out. */
export function definiteMetaCode(err: unknown): number | null {
  return err instanceof MetaApiError && err.httpStatus >= 400 && err.httpStatus < 500 && Number.isSafeInteger(err.code)
    ? err.code : null;
}

/**
 * The HTTP status of a send with a requestKey that was certainly refused. 502 with Meta's code says so by itself; without
 * one (Meta gave none, or it was refused before Meta) it is 422, because a caller reads a bare 502 as "maybe sent".
 */
export function keyedRefusalStatus(err: unknown): 422 | 502 {
  const refused = refusedBeforeProvider(err) || (err instanceof MetaApiError && err.httpStatus >= 400 && err.httpStatus < 500);
  return refused && definiteMetaCode(err) === null ? 422 : 502;
}

/** Map a sender-number failure to the send core's typed error. */
function senderConfigError(error: unknown): unknown {
  if (error instanceof NoNumberError) {
    if (error.reason === 'disconnected') {
      return new SendMessageError('whatsapp_number_disconnected', numberErrorText(error), 409);
    }
    return error.reason === 'none'
      ? new SendMessageError(
          'whatsapp_not_configured',
          'WhatsApp not configured. Please set up your WhatsApp integration first.',
          400
        )
      : new SendMessageError('whatsapp_number_unavailable', numberErrorText(error), 400);
  }
  if (error instanceof TemplateNumberMismatchError) {
    return new SendMessageError(error.code, numberErrorText(error), 422);
  }
  return error;
}

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  /** The place for `messageType === 'location'`. */
  location?: unknown;
  /** `messageType === 'text'` from the inbox only: ask WhatsApp to show a preview of the first link. */
  linkPreview?: boolean;
  /** The cards for `messageType === 'contacts'`, already read and checked on the server (extras-send.ts). */
  contactCards?: ContactCard[];
  /** `messageType === 'audio'` from the inbox only: an OGG/OPUS recording, sent as a voice message. */
  voice?: boolean;
  replyToMessageId?: string | null;
  /**
   * The signed-in member sending from the inbox, stored as messages.sender_id
   * for agent attribution. Omitted by the public API (an API key is not a
   * member), so those messages stay unattributed.
   */
  senderId?: string | null;
  /**
   * `messageType === 'text'` from the inbox only (A03, 235): the member's name for customers, read and measured by the send route.
   * WhatsApp gets it above the text; the stored text stays without it and messages.sender_name keeps it.
   */
  senderName?: string | null;
  /** Set by the public API only: stored as interactive_payload.sent_via while the message log is on, never sent to Meta. */
  source?: 'api';
  /**
   * The inbox's safe resend (`<member id>:<client_request_id>`): the provider call goes through one outbound intent with
   * this key, and a lost answer is `send_uncertain`, also when Meta refused only the second part of a message sent in two
   * (interactive-delivery.ts). `meta_error` then always means nothing was delivered.
   */
  requestKey?: string;
  /**
   * With a requestKey whose intent is 'accepted' only: stores the message that reached the customer but was never saved.
   * It can not send. A button that starts a workflow gets a new id here, so a tap on the sent one does not start it.
   */
  recordOnly?: boolean;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API) — every query is filtered by `accountId`
 * either way, so tenancy holds regardless of which client is passed.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
  /** Structured template values; checked here so a bad shape 400s early. */
  templateMessageParams?: unknown;
  /** The place for a location message. */
  location?: unknown;
}): void {
  const { messageType, contentText, mediaUrl, templateName, interactivePayload } =
    params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)
    && !(whatsappExtrasEnabled() && EXTRA_MESSAGE_TYPES.includes(messageType))) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  if (messageType === 'template') {
    const parsed = parseSendTimeParams(params.templateMessageParams);
    if (!parsed.ok) throw new SendMessageError('bad_request', parsed.error, 400);
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (messageType === 'location' && !parseSendLocation(params.location)) {
    throw new SendMessageError(
      'bad_request',
      'location needs a latitude (-90..90) and longitude (-180..180); name up to 100 and address up to 300 characters',
      400
    );
  }

  if ((isMediaKind || messageType === 'sticker') && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  db: DataClient,
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    templateParams,
    templateMessageParams,
    interactivePayload: sourceInteractivePayload,
    replyToMessageId,
    senderId,
  } = params;
  const location = messageType === 'location' ? parseSendLocation(params.location) : null;
  const contactCards = messageType === 'contacts' ? params.contactCards ?? [] : null;
  const sticker = messageType === 'sticker';
  const senderName = messageType === 'text' ? params.senderName || null : null;

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  let interactivePayload = sourceInteractivePayload;
  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
    templateMessageParams,
    location: params.location,
  });
  if (contactCards && !contactCards.length) {
    throw new SendMessageError('bad_request', 'contacts are required for contacts messages', 400);
  }
  // Validated just above; the typed copy is what reaches the builder.
  const parsedParams = parseSendTimeParams(templateMessageParams);
  const messageParams: SendTimeParams | undefined = parsedParams.ok ? parsedParams.value : undefined;

  const isMediaKind = sticker || (MEDIA_KINDS as readonly string[]).includes(messageType);
  const voice = messageType === 'audio' && params.voice === true;

  // Conversation + contact, account-scoped.
  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('*, contact:contacts(*)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .single();

  if (convError || !conversation) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  // WhatsApp only: an Instagram conversation (no number) would otherwise send
  // from the default number to a linked contact's phone. Public API v1 and MCP
  // reach this core too, so they refuse it as well.
  try {
    assertWhatsAppConversation(conversation as { channel: string | null | undefined });
  } catch (error) {
    if (error instanceof NoNumberError) throw new SendMessageError('channel_not_supported', numberErrorText(error), 409);
    throw error;
  }

  const contact = conversation.contact;

  // A contact is addressable by phone number OR by business-scoped user
  // ID. Meta withholds the phone number for a customer who has adopted
  // a WhatsApp username, so those contacts carry only a BSUID and are
  // reached through Meta's `recipient` field instead of `to` (issue
  // #519). Phone stays preferred when we have one: only it supports the
  // trunk-prefix variant retry below.
  const resolvedTarget = resolveContactSendTarget(contact);
  if (!resolvedTarget) {
    throw new SendMessageError(
      'bad_request',
      contact?.phone
        ? 'Invalid phone number format'
        : 'Contact has no phone number or WhatsApp user ID',
      400
    );
  }
  const sendTarget = resolvedTarget.target;
  const hasValidPhone = resolvedTarget.isPhone;
  const sanitizedPhone = hasValidPhone ? sendTarget : '';

  // The conversation's number (default for a legacy row without one),
  // account-scoped. A disconnected number is refused, never swapped for another.
  const config = await loadSenderConfig(
    db,
    accountId,
    (conversation as { whatsapp_config_id?: string | null }).whatsapp_config_id ?? null
  ).then(assertNumberConnected).catch((error: unknown) => {
    throw senderConfigError(error);
  });

  const accessToken = decrypt(config.access_token);

  if (messageType === 'interactive') {
    try {
      await assertInteractiveTargets(db, accountId, interactivePayload!, { refuseOwnScope: true });
      interactivePayload = bindInteractiveActions(interactivePayload!);
    } catch (error) {
      throw new SendMessageError('bad_request', error instanceof Error ? error.message : 'Invalid interactive action', 400);
    }
  }

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (isLegacyFormat(config.access_token)) {
    void db
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }

  // Resolve the reply target to its Meta message_id. The parent must
  // belong to this same conversation — otherwise a caller could quote
  // messages they can't see by guessing UUIDs.
  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const { data: parent, error: parentError } = await db
      .from('messages')
      .select('message_id, conversation_id')
      .eq('id', replyToMessageId)
      .eq('conversation_id', conversationId)
      .maybeSingle();

    if (parentError || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
    }
  }

  // Template row — needed for the send-builder's header + button
  // components AND for the body we persist. The lookup tolerates the
  // en / en_US split so a caller that omits the language still resolves
  // a row (see resolveTemplateRow).
  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  if (messageType === 'template' && templateName) {
    const resolved = await resolveTemplateRow(
      db,
      accountId,
      templateName,
      templateLanguage
    );
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
    // A template synced from another WABA cannot be sent from this number.
    try {
      assertTemplateOnNumber(templateRow, config);
    } catch (error) {
      throw senderConfigError(error);
    }
    // S10b: the workspace's marketing choices, before the bot is paused or Meta is called.
    const off = await marketingRefusal(accountId, templateRow);
    if (off) throw new SendMessageError(off.code, off.message, 409);
    if (params.source === 'api' && contact.opted_out_at && await apiKeepsOptOuts(accountId, templateRow?.category)) {
      throw new SendMessageError('contact_opted_out', 'The contact opted out of marketing messages', 409);
    }
    // Both callers (inbox and the public API) may send every kind,
    // authentication included. Building the components once here turns a
    // missing value (location, offer expiry, one-time code, card
    // variable…) into a 400 before the bot is paused or Meta is called.
    if (templateRow) {
      try {
        buildSendComponents(templateRow, {
          ...messageParams,
          body: messageParams?.body ?? templateParams,
        });
      } catch (err) {
        throw new SendMessageError(
          'bad_request',
          err instanceof Error ? err.message : 'Invalid template values',
          400
        );
      }
    }
  }

  // Anything but a template needs the 24-hour customer service window (the
  // catalogue, form and payment-link sends apply the same rule). Refused here
  // with a clear 409, before the bot is paused or Meta is called.
  // The newest customer message comes from conversations.last_customer_message_at, a subquery over every
  // message: a message hidden from the team (v2.4-j) still opened the window, so an agent's
  // reply is not refused because the agent no longer sees the customer's latest message.
  if (messageType !== 'template' && !params.recordOnly) {
    const { data: windowRow, error: windowError } = await db
      .from('conversations')
      .select('last_customer_message_at')
      .eq('account_id', accountId)
      .eq('id', conversationId)
      .maybeSingle();
    if (windowError) throw new SendMessageError('internal', 'Could not check the customer service window', 503);
    const lastAt = (windowRow as { last_customer_message_at?: string | null } | null)?.last_customer_message_at ?? null;
    if (!getSessionWindow(lastAt ? new Date(lastAt).toISOString() : null, Date.now()).active) {
      throw new SendMessageError(
        'window_closed',
        'The 24-hour customer service window is closed. Send an approved template instead.',
        409
      );
    }
  }

  // The agent stepping in: automated replies pause (for the workspace's
  // agent_reply_pause_minutes, or until resumed when unset) before the send.
  try {
    if (!params.recordOnly) await pauseForAgentReplyNow(accountId, conversationId, senderId ?? null);
  } catch {
    throw new SendMessageError('internal', 'Could not pause bot replies before sending', 503);
  }

  const interactiveDelivery = messageType === 'interactive' ? createInteractiveDelivery({
    db, accountId, conversationId, senderType: 'agent', senderId, phoneNumberId: config.phone_number_id,
    accessToken, payload: interactivePayload!, contextMessageId, replyToMessageId: replyToMessageId || undefined, source: params.source,
  }) : null;

  // A template's FLOW buttons each get a fresh form session for this send
  // (created once, not per phone-number variant).
  const flowTokens = messageType === 'template' && templateRow && !params.recordOnly
    ? await templateFlowTokens({ accountId, buttons: templateRow.buttons, contactId: contact.id, conversationId })
    : undefined;

  // Decided once, before the intent and the phone-variant retry, so every variant keeps the route.
  // No local template row means an unknown category: never the marketing route.
  const route = messageType === 'template'
    ? await chooseTemplateRoute({ accountId, phoneNumberId: config.phone_number_id, category: templateRow?.category, recipient: sendTarget })
    : null;
  const templateSendParams = () =>
    resolveTemplateMediaParams(accountId, templateRow, flowTokens ? { ...messageParams, flowTokens } : messageParams);
  // One intent for the whole send: the marketing route, and every send with a requestKey.
  const intentKey = params.requestKey ? `inbox:${conversationId}:${params.requestKey}`
    : route?.marketing ? `inbox-template:${conversationId}:${randomUUID()}:${MARKETING_ROUTE}` : null;
  // With an intent only: resolved before it, so a storage failure never looks like an unclear send.
  let resolvedParams: SendTimeParams | undefined;
  let resolvedLink: string | undefined;

  // WhatsApp takes a voice message only with the codec in its type; a recording is stored as plain audio/ogg.
  const mediaLink = () => (voice ? providerMediaUrl(accountId, mediaUrl!, 'audio/ogg; codecs=opus') : providerMediaUrl(accountId, mediaUrl!));

  const attempt = async (phone: string): Promise<{ id: string; route?: string }> => {
    if (messageType === 'template') {
      const args: SendTemplateMessageArgs = {
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        templateName: templateName!,
        language: sendLanguage,
        template: templateRow ?? undefined,
        messageParams: intentKey ? resolvedParams : await templateSendParams(),
        params: templateParams || [],
        contextMessageId,
      };
      const result = route?.marketing
        ? await sendTemplateRouted(args, { accountId, category: templateRow?.category, cache: route.cache })
        : await sendTemplateMessage(args);
      return { id: result.messageId, route: result.route };
    }
    if (isMediaKind) {
      const result = await sendMediaMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        kind: messageType as MediaKind | 'sticker',
        link: resolvedLink ?? await mediaLink(),
        caption: contentText || undefined,
        filename: filename || undefined,
        ...(voice ? { voice } : {}),
        contextMessageId,
      });
      return { id: result.messageId };
    }
    if (messageType === 'interactive') {
      return { id: await interactiveDelivery!.send(phone) };
    }
    if (contactCards) {
      const result = await sendContactsMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        contacts: contactCards,
        contextMessageId,
      });
      return { id: result.messageId };
    }
    if (location) {
      const result = await sendLocationMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        location: {
          type: 'location',
          latitude: location.latitude,
          longitude: location.longitude,
          ...(location.name ? { name: location.name } : {}),
          ...(location.address ? { address: location.address } : {}),
        },
        contextMessageId,
      });
      return { id: result.messageId };
    }
    const result = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: senderName ? withCustomerName(senderName, contentText!) : contentText!,
      contextMessageId,
      ...(params.linkPreview === true ? { linkPreview: true } : {}),
    });
    return { id: result.messageId };
  };

  // Send via Meta — retry across phone-number variants if Meta rejects
  // with "recipient not in allowed list"; persist a working variant
  // back to the contact so the next send goes straight through.
  let waMessageId = '';
  let workingPhone = sendTarget;
  let sentRoute: string | undefined;
  const runVariants = async (): Promise<{ id: string; route?: string }> => {
    // Variants only make sense for a phone number — a BSUID is opaque
    // and has exactly one correct form, so it gets a single attempt.
    const variants = hasValidPhone ? phoneVariants(sanitizedPhone) : [sendTarget];
    let lastError: unknown = null;

    for (const [variantIndex, variant] of variants.entries()) {
      try {
        const sent = await attempt(variant);
        workingPhone = variant;
        return sent;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] phone variant ${variantIndex + 1}/${variants.length} rejected by Meta, trying next…`
        );
      }
    }

    throw lastError ?? new NotDispatchedError('No phone variant to send to');
  };
  try {
    let sent: { id: string; route?: string };
    if (params.recordOnly) {
      if (!params.requestKey) throw new NotDispatchedError('recordOnly needs a requestKey');
      // The intent is accepted, so this returns its stored result; the callback is there to make sure nothing is sent.
      sent = await dispatchOnceOrUncertain(accountId, intentKey!, async () => { throw new NotDispatchedError('Record only'); });
    } else if (intentKey) {
      if (messageType === 'template') resolvedParams = await templateSendParams();
      if (isMediaKind) resolvedLink = await mediaLink();
      await interactiveDelivery?.prepare();
      // An unclear answer is listed under Needs review, never sent again.
      sent = await dispatchOnceOrUncertain(accountId, intentKey, async () => {
        try {
          return await runVariants();
        } catch (err) {
          // The first part reached the customer: never "refused".
          if (interactiveDelivery?.partlySent()) throw new UncertainDispatchError();
          throw err;
        }
      });
    } else {
      sent = await runVariants();
    }
    // An intent an admin marked as sent has no provider id.
    if (intentKey && !sent.id) throw new UncertainDispatchError();
    waMessageId = sent.id;
    sentRoute = sent.route;
  } catch (err) {
    if (err instanceof UncertainDispatchError) throw new SendMessageError('send_uncertain', params.requestKey ? tApi('send.uncertain') : tSend('uncertain'), 409);
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    console.error('[send-message] Meta send failed for all variants:', message);
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, params.requestKey ? keyedRefusalStatus(err) : 502, definiteMetaCode(err));
  }

  if (hasValidPhone && workingPhone !== sanitizedPhone) {
    console.log(
      '[send-message] Auto-corrected contact phone to the variant Meta accepted'
    );
    await db
      .from('contacts')
      .update({ phone: workingPhone })
      .eq('id', contact.id);
  }

  // Persist the sent message. Field names MUST match the messages
  // schema (see 001_initial_schema.sql).
  // Interactive messages persist the body as content_text (so the
  // conversation-list preview reads sensibly) plus the full structured
  // payload so the thread can re-render the buttons / rows.
  //
  // Templates persist the *substituted* body. The composer pre-renders
  // and posts it as contentText; every other caller (the public API,
  // most importantly) sends none, and storing null there left the
  // Inbox rendering an empty bubble — issue #483.
  const persistedText =
    messageType === 'interactive'
      ? interactivePayload!.body
      : location
        ? [location.name, location.address].filter(Boolean).join(' · ') || null
      : contactCards
        ? contactCardsText(contactCards)
      : sticker
        ? null
      : messageType === 'template'
        ? templateContentText(
            templateRow,
            templateBodyParams(templateParams, templateMessageParams),
            contentText
          )
        : (contentText ?? null);

  // A location keeps the same shape an inbound one has (interactive_payload.location).
  const storedPayload =
    messageType === 'interactive'
      ? interactivePayload
      : location
        ? { location: { latitude: location.latitude, longitude: location.longitude,
            name: location.name ?? undefined, address: location.address ?? undefined } }
        : contactCards
          ? { contacts: contactCards }
          : sticker ? { sticker: true } : null;
  // The table knows no cards and stickers: a card is an interactive message, a sticker a picture (as received ones are).
  const storedType = contactCards ? 'interactive' : sticker ? 'image' : messageType;
  const apiMarker = apiSendMarker(params.source);

  const { data: messageRecord, error: msgError } = await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: senderId || null,
      ...(senderName ? { sender_name: senderName } : {}),
      content_type: storedType,
      content_text: persistedText,
      media_url: mediaUrl || null,
      template_name: templateName || null,
      interactive_payload: apiMarker ? { ...storedPayload, ...apiMarker } : storedPayload,
      message_id: waMessageId,
      status: 'sent',
      reply_to_message_id: replyToMessageId || null,
    })
    .select()
    .single();

  if (msgError) {
    // Code only: a Postgres error's detail can carry the failing row (message content).
    console.error('[send-message] error inserting sent message:', msgError.code ?? 'unknown');
    throw new SendMessageError(
      'db_error',
      `Message sent to Meta but failed to save to DB: ${msgError.message}`,
      500
    );
  }

  if (sentRoute) await markMessageRoute(accountId, waMessageId);

  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${storedType}]`;

  await db
    .from('conversations')
    .update({
      last_message_text: lastMessageText,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId);

  // Pause the active Flow run on this conversation — the agent stepping in
  // is the strongest "yield, human is here" signal. A run belongs to one
  // conversation (one per WhatsApp number), so a reply on number B leaves a
  // run waiting on number A's conversation alone. Best-effort.
  try {
    const { error: pauseErr } = await databaseAdmin()
      .from('flow_runs')
      .update({
        status: 'paused_by_agent',
        ended_at: new Date().toISOString(),
        end_reason: 'agent_replied',
      })
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .eq('conversation_id', conversationId)
      .eq('status', 'active');
    if (pauseErr) {
      console.error('[flows] pause-on-agent-send failed:', pauseErr.message);
    }
  } catch (err) {
    console.error(
      '[flows] pause-on-agent-send threw:',
      err instanceof Error ? err.message : err
    );
  }

  return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
}
