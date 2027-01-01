// The request of POST /api/v1/messages and of its prepare step (backlog 290): both read and check the body here, before any contact or
// conversation is created.
import type { DataClient } from '@/lib/data/types';
import { manualReplyBlock } from '@/lib/platform/lifecycle';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { loadSenderConfig, loadSenderConfigByPhoneNumberId, numberErrorText } from '@/lib/whatsapp/sender-config';
import { assertTemplateValues, SendMessageError, VALID_MESSAGE_TYPES, validateSendMessageParams } from '@/lib/whatsapp/send-message';
import { renderTemplateBody, resolveTemplateRow, templateBodyParams, templateContentText } from '@/lib/whatsapp/template-body';
import type { CarouselCardSendParams, SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import { parseSendTimeParams } from '@/lib/whatsapp/template-send-params';
import type { MessageTemplate, TemplateButton } from '@/types';
import { apiV1ExtrasEnabled } from './extras-flag';
import { canSendAs, findSendableMedia } from './media';

/**
 * The message types the public API accepts: the send core's types except 'location', which only the inbox
 * composer sends (its coordinates are not part of the v1 contract). The contract stays closed.
 */
const V1_MESSAGE_TYPES: readonly string[] = VALID_MESSAGE_TYPES.filter((t) => t !== 'location');

/** The checked request; throws SendMessageError. Writes nothing. */
export async function readMessageRequest(ctx: { db: DataClient; accountId: string }, body: Record<string, unknown>) {
  const to = typeof body.to === 'string' ? body.to.trim() : '';
  if (!to) {
    throw new SendMessageError('bad_request', "'to' is required", 400);
  }

  const type = typeof body.type === 'string' ? body.type : 'text';
  if (!V1_MESSAGE_TYPES.includes(type)) {
    throw new SendMessageError('bad_request', `Unsupported type "${type.slice(0, 40)}"`, 400);
  }

  let mediaUrl = typeof body.media_url === 'string' ? body.media_url : null;
  let filename = typeof body.filename === 'string' ? body.filename : null;
  // Off: an unknown field, as before.
  if (apiV1ExtrasEnabled() && body.media_id !== undefined && body.media_id !== null) {
    if (typeof body.media_id !== 'string') throw new SendMessageError('bad_request', "'media_id' must be a string", 400);
    if (body.media_url !== undefined && body.media_url !== null)
      throw new SendMessageError('bad_request', "Send either 'media_id' or 'media_url', not both", 400);
    const media = await findSendableMedia(ctx.accountId, body.media_id);
    if (!media) throw new SendMessageError('not_found', 'Media not found', 404);
    if (!canSendAs(type, media.type))
      throw new SendMessageError('bad_request', `This file is ${media.type.slice(0, 80)}, which WhatsApp does not take as type "${type}". Send it as a document.`, 400);
    mediaUrl = media.url;
    filename ??= media.name;
  }

  // Unpack the optional `template` object into the flat params the
  // send core expects. `params` as an array → legacy positional body
  // params; as an object → structured header/body/button params.
  const template =
    body.template && typeof body.template === 'object'
      ? (body.template as Record<string, unknown>)
      : null;
  const templateParams = Array.isArray(template?.params)
    ? (template.params as unknown[]).filter(
        (p): p is string => typeof p === 'string'
      )
    : undefined;
  const templateMessageParams =
    template?.params && !Array.isArray(template.params)
      ? template.params
      : undefined;

  // Validate the message shape BEFORE resolveConversationByPhone
  // finds-or-creates a contact + conversation, so a bad payload 400s
  // without leaving an orphan contact/conversation behind.
  // Validated by `validateSendMessageParams` below; the cast just bridges
  // the untyped JSON body to the send-core param type.
  const interactivePayload =
    body.interactive_payload && typeof body.interactive_payload === 'object'
      ? (body.interactive_payload as InteractiveMessagePayload)
      : null;

  validateSendMessageParams({
    messageType: type,
    contentText: typeof body.text === 'string' ? body.text : null,
    mediaUrl,
    templateName: typeof template?.name === 'string' ? template.name : null,
    interactivePayload,
    templateMessageParams,
  });

  // A platform admin may block manual replies for a workspace (abuse); an API key
  // sends on the workspace's behalf, so it is refused the same way as the inbox,
  // before any contact or conversation is created.
  const block = await manualReplyBlock({ accountId: ctx.accountId, role: 'owner' });
  if (block === 'demo') throw new SendMessageError('demo_workspace', 'This is a demo workspace, so nothing is sent', 403);
  if (block) {
    throw new SendMessageError('workspace_manual_blocked', 'Sending from this workspace is paused by Bodhinox support', 403);
  }

  // The number to send from: the one named by phone_number_id, else
  // the workspace default (resolveConversationByPhone picks it).
  if (body.phone_number_id !== undefined && body.phone_number_id !== null && typeof body.phone_number_id !== 'string') {
    throw new SendMessageError('bad_request', "'phone_number_id' must be a string", 400);
  }
  let whatsappConfigId: string | null = null;
  if (typeof body.phone_number_id === 'string' && body.phone_number_id.trim()) {
    try {
      whatsappConfigId = (await loadSenderConfigByPhoneNumberId(ctx.db, ctx.accountId, body.phone_number_id.trim())).id;
    } catch (error) {
      if (error instanceof NoNumberError) {
        if (error.reason === 'disconnected') throw new SendMessageError('whatsapp_number_disconnected', numberErrorText(error), 409);
        throw error.reason === 'none'
          ? new SendMessageError('whatsapp_not_configured', 'WhatsApp not configured. Please set up your WhatsApp integration first.', 400)
          : new SendMessageError('whatsapp_number_unavailable', numberErrorText(error), 400);
      }
      throw error;
    }
  }

  return {
    to,
    name: typeof body.name === 'string' ? body.name : null,
    whatsappConfigId,
    params: {
      messageType: type,
      contentText: typeof body.text === 'string' ? body.text : null,
      mediaUrl,
      filename,
      templateName: typeof template?.name === 'string' ? template.name : null,
      templateLanguage: typeof template?.language === 'string' ? template.language : null,
      templateParams,
      templateMessageParams,
      interactivePayload,
      replyToMessageId: typeof body.reply_to_message_id === 'string' ? body.reply_to_message_id : null,
      source: 'api' as const,
    },
  };
}

export type MessageRequest = Awaited<ReturnType<typeof readMessageRequest>>;

/** What a template says and how it is sent: two rows that differ here send something else. */
export const templateState = (row: MessageTemplate | null) => row && {
  id: row.id, name: row.name, language: row.language, category: row.category, status: row.status, kind: row.template_kind, header: [row.header_type, row.header_content, row.header_media_url],
  body: row.body_text, footer: row.footer_text, buttons: row.buttons, cards: row.cards, auth: row.auth_options, offer: row.lto,
};

const fill = (text: string, value: string | undefined) => (value === undefined ? text : text.replace(/\{\{\d+\}\}/g, () => value));

const shownButtons = (buttons: TemplateButton[] | undefined | null, values: Record<number, string> | undefined, coupon?: string) =>
  (buttons ?? []).map((button, i) => {
    const value = values?.[i];
    switch (button.type) {
      case 'URL': return { type: button.type, text: button.text, url: fill(button.url, value) };
      case 'PHONE_NUMBER': return { type: button.type, text: button.text, phone_number: button.phone_number };
      case 'COPY_CODE': return { type: button.type, text: button.text, code: value?.trim() || coupon?.trim() || button.example };
      case 'QUICK_REPLY': return { type: button.type, text: button.text, ...(value === undefined ? {} : { payload: value }) };
      case 'FLOW': return { type: button.type, text: button.text, flow_id: button.flow_id };
      default: return { type: button.type, text: button.text };
    }
  });

/** Backlog 290: a template beside its text, with the values of this send. The confirmation covers all of it, so the preview shows all of it. */
export function templateParts(row: MessageTemplate | null, values: SendTimeParams = {}) {
  if (!row) return null;
  const media = (own: string | undefined, sent: Pick<CarouselCardSendParams, 'headerMediaUrl' | 'headerMediaId'>) =>
    (sent.headerMediaId ? { media_id: sent.headerMediaId } : { media_url: sent.headerMediaUrl ?? own ?? null });
  return {
    header: !row.header_type ? null
      : row.header_type === 'text' ? { type: row.header_type, text: fill(row.header_content ?? '', values.headerText) }
      : row.header_type === 'location' ? { type: row.header_type, location: values.location ?? null }
      : { type: row.header_type, ...media(row.header_media_url, values) },
    footer: row.footer_text ?? null,
    buttons: shownButtons(row.buttons, values.buttonParams, values.couponCode),
    ...(row.cards?.length ? { cards: row.cards.map((card, i) => {
      const own = values.cards?.[i] ?? {};
      return { header: { type: card.header_type, ...media(card.header_media_url, own) }, text: renderTemplateBody(card.body_text, own.body ?? []), buttons: shownButtons(card.buttons, own.buttonParams) };
    }) } : {}),
    ...(row.lto ? { offer: { text: row.lto.text, ends_at: values.offerExpirationTimeMs ? new Date(values.offerExpirationTimeMs).toISOString() : null } } : {}),
    ...(values.authCode ? { code: values.authCode } : {}),
  };
}

/** Backlog 290: what the request would send, from which number, and the state its confirmation is bound to. Writes nothing. */
export async function previewMessage(ctx: { db: DataClient; accountId: string }, request: MessageRequest) {
  const { params } = request;
  const to = parseInternationalPhone(request.to);
  if (!to) throw new SendMessageError('bad_request', "'to' must be an international phone number with a leading + and country code (e.g. +14155550123)", 400);
  const number = await loadSenderConfig(ctx.db, ctx.accountId, request.whatsappConfigId).catch((error: unknown) => {
    throw error instanceof NoNumberError ? new SendMessageError('whatsapp_number_unavailable', numberErrorText(error), 400) : error;
  });
  const template = params.messageType === 'template' && params.templateName
    ? (await resolveTemplateRow(ctx.db, ctx.accountId, params.templateName, params.templateLanguage)).row : null;
  const values = parseSendTimeParams(params.templateMessageParams);
  if (template) assertTemplateValues(template, values.ok ? values.value : undefined, params.templateParams);
  return {
    whatsappConfigId: number.id,
    state: { number: number.id, template: templateState(template) },
    preview: {
      to: `+${to.replace(/^\+/, '')}`,
      from_phone_number_id: number.phone_number_id,
      type: params.messageType,
      // A template this workspace has no copy of cannot be shown; the name still is.
      text: params.messageType === 'template' ? templateContentText(template, templateBodyParams(params.templateParams, params.templateMessageParams))
        : params.messageType === 'interactive' ? params.interactivePayload?.body ?? null : params.contentText,
      media_url: params.mediaUrl,
      filename: params.filename,
      template: params.templateName && { name: params.templateName, language: template?.language ?? params.templateLanguage,
        // Without a copy the values are shown as they were given.
        ...(templateParts(template, values.ok ? values.value : undefined) ?? { values: params.templateMessageParams ?? params.templateParams ?? null }) },
      // Buttons with their links, list rows, header picture and footer, as given.
      interactive: params.messageType === 'interactive' ? params.interactivePayload : null,
      reply_to_message_id: params.replyToMessageId,
      // The name the contact gets.
      name: request.name,
    },
  };
}
