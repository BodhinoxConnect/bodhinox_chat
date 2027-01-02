// Channel-aware flow sends (Phase 11, design section 8).
//
// Every flow step that messages the customer goes through flowSend with the
// step's existing outbound intent key, so the WhatsApp path is exactly what it
// was: dispatchOnce(key, engineSend*) (meta-send.ts, unchanged). Batch D: a
// single-message WhatsApp send (text, payment link, media, buttons/list without
// media) that Meta refuses with a throughput limit is retried at most twice in
// process (lib/jobs/dispatch-retry.ts). Bot pause, suspension and the conversation are
// re-checked after each wait, before the intent is re-claimed, so an agent takeover stops
// the retry with the intent still 'failed'. Instagram is never retried.
//
// On an Instagram conversation the send is prepared and refused BEFORE any
// intent exists (src/lib/channels/sender.ts): window closed, account
// disconnected / token invalid / scope missing, text over 1000 bytes, choices
// that do not fit quick replies, a media type Instagram cannot carry, or a
// location/address request. Those surface as the step's failure in the run log
// (an InstagramError / ChannelUnavailableError message carries only the fixed
// code). Only the Graph call happens inside dispatchOnce, so an ambiguous
// outcome stays 'unknown' and is never re-sent. Flow sends are automated: they
// never carry the Human Agent tag.
//
// Stage 2 adds the Instagram-only shapes: cards and galleries (generic
// template) and button templates (text with link or postback buttons).
//
// left-e: on a website chat a send is a stored message, no provider call (lib/webchat/flow-send.ts), still under the
// step's intent so a replay, "needs review" and the wording stats behave as on the other channels. Everything that
// can refuse it is checked before the intent. A website chat never falls back to the WhatsApp senders.
//
// v2.3-g: on Messenger a send is refused before the intent like Instagram's (lib/messenger/sender.ts: Page, block, 24-hour window, limits with
// the filled-in texts, the stored file's type and size), and only with the switch, the plan and the person's consent. The menu of a
// buttons step is a button template; taps of a question and a list are quick replies. It is never retried and never has the Human Agent tag.
//
// The channel always comes from the conversation row, never from the run's
// variables or the inbound payload. Nothing here logs customer content.
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { dispatchWithTransientRetry } from '@/lib/jobs/dispatch-retry';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { assertBotRepliesEnabled, automatedSendStopReason } from '@/lib/whatsapp/bot-pause';
import { ownMediaObject, providerMediaUrl } from '@/lib/storage/server';
import {
  ChannelUnavailableError,
  checkInstagramButtonTemplate,
  checkInstagramCards,
  checkInstagramChoices,
  checkInstagramMedia,
  checkInstagramText,
  loadInstagramTarget,
  sendInstagramButtonTemplate,
  sendInstagramCards,
  sendInstagramChoices,
  sendInstagramMedia,
  sendInstagramText,
  storeInstagramSentMessage,
  tapOfRun,
  WINDOW_REFUSED,
  type InstagramMedia,
  type InstagramSendContext,
  type InstagramTarget,
} from '@/lib/channels/sender';
import type { ConversationChannel } from '@/lib/channels/capabilities';
import { messengerAutomationRefusal } from '@/lib/messenger/automation';
import { MessengerError } from '@/lib/messenger/errors';
import type { MessengerContent } from '@/lib/messenger/graph';
import { messengerMediaAllowed } from '@/lib/messenger/limits';
import { checkMessengerSend, sendMessengerMessage, type MessengerSend } from '@/lib/messenger/sender';
import { ConsentSuppressedError } from '@/lib/whatsapp/bot-pause-error';
import { webchatFlowsEnabled } from '@/lib/webchat/config';
import { isMetaWindowRefusal, type IgGenericCard, type IgTemplateButton, type QuickReply, type SentMessage } from '@/lib/instagram/graph';
import { instagramLimitProtectionEnabled } from '@/lib/instagram/config';
import { BlankMessageError, InstagramError } from '@/lib/instagram/errors';
import { heldByLimit } from '@/lib/instagram/send-limits';
import type { WebchatFlowContent } from '@/lib/webchat/flow-send';
import { paymentCard, paymentCardPayload } from '@/lib/payments/payment-card';
import { databaseAdmin } from './admin-client';
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendLocation,
  engineSendMedia,
  engineSendText,
} from './meta-send';

type TextArgs = Parameters<typeof engineSendText>[0];
type MediaArgs = Parameters<typeof engineSendMedia>[0];
type LocationArgs = Parameters<typeof engineSendLocation>[0];
type ButtonsArgs = Parameters<typeof engineSendInteractiveButtons>[0];
type ListArgs = Parameters<typeof engineSendInteractiveList>[0];

/** The run a send belongs to (the Instagram-only sends carry just this). */
interface InstagramOnlyArgs { accountId: string; conversationId: string }

/**
 * One customer-facing flow send, in the shape the WhatsApp engine senders
 * take. `cards` (a card or gallery) and `button_template` (text with link or
 * postback buttons) exist only on Instagram: on a WhatsApp conversation they
 * are refused before any intent (Messenger has both). `payment_link` is the payment step's message:
 * on WhatsApp it is the text (message, then the URL); on Instagram it is a
 * card (the message with a "Pay now" URL button), or the same text when the
 * link or message cannot be a card.
 */
export type FlowSend =
  | { kind: 'text'; args: TextArgs }
  | { kind: 'media'; args: MediaArgs }
  // A05: a map pin, WhatsApp only. Instagram and website chat refuse it before any intent.
  | { kind: 'location'; args: LocationArgs }
  // `menu`: the buttons step itself, on Messenger real buttons; without it (a question's taps) quick replies.
  | { kind: 'buttons'; args: ButtonsArgs; menu?: true }
  | { kind: 'list'; args: ListArgs }
  | { kind: 'payment_link'; args: TextArgs & { message: string; url: string } }
  | { kind: 'cards'; args: InstagramOnlyArgs & { cards: IgGenericCard[] } }
  | { kind: 'button_template'; args: InstagramOnlyArgs & { text: string; buttons: IgTemplateButton[] } };

type WhatsAppSend = Extract<FlowSend, { kind: 'text' | 'media' | 'location' | 'buttons' | 'list' | 'payment_link' }>;

/** `whatsapp_message_id` keeps the engine's existing field name; on Instagram it is the Meta mid. */
export interface FlowSendResult {
  whatsapp_message_id: string;
  provider_message_id?: string;
}

interface RunRef {
  account_id: string;
  conversation_id: string | null;
  /** The flow run that sends; absent for the other callers (rules, away and stop replies). */
  id?: string;
}

const channelCache = new WeakMap<object, Promise<ConversationChannel>>();

/** The conversation's channel from its row; a missing row or a pre-Phase 11 row is WhatsApp. */
export async function conversationChannel(accountId: string, conversationId: string | null): Promise<ConversationChannel> {
  if (!conversationId) return 'whatsapp';
  const { data, error } = await databaseAdmin()
    .from('conversations')
    .select('channel')
    .eq('account_id', accountId)
    .eq('id', conversationId)
    .maybeSingle();
  if (error) throw new Error('Conversation channel lookup failed');
  const channel = (data as { channel?: string | null } | null)?.channel;
  return channel === 'instagram' || channel === 'webchat' || channel === 'messenger' ? channel : 'whatsapp';
}

/** The run's conversation channel, read once per loaded run object (a conversation never changes channel). */
export function runChannel(run: RunRef): Promise<ConversationChannel> {
  let channel = channelCache.get(run);
  if (!channel) {
    channel = conversationChannel(run.account_id, run.conversation_id);
    channelCache.set(run, channel);
    channel.catch(() => channelCache.delete(run));
  }
  return channel;
}

function whatsappSend(send: WhatsAppSend): Promise<FlowSendResult> {
  switch (send.kind) {
    case 'text':
    case 'payment_link': return engineSendText(send.args);
    case 'media': return engineSendMedia(send.args);
    case 'location': return engineSendLocation(send.args);
    case 'buttons': return engineSendInteractiveButtons(send.args);
    case 'list': return engineSendInteractiveList(send.args);
  }
}

/**
 * Send a flow step's message on the run's channel under the step's intent key.
 * WhatsApp: unchanged. Instagram, Messenger and website chat: refused before the intent when it cannot go.
 */
export async function flowSend(run: RunRef, key: string, send: FlowSend): Promise<FlowSendResult> {
  const channel = await runChannel(run);
  if (channel === 'webchat') return webchatFlowSend(key, send);
  if (channel === 'messenger') return messengerFlowSend(key, send);
  if (channel !== 'instagram') {
    // Instagram-only shapes never reach WhatsApp, and no intent is claimed for them.
    if (send.kind === 'cards' || send.kind === 'button_template') throw new ChannelUnavailableError('interactive');
    // A single provider message is retried a bounded number of times after a rate-limit refusal (Batch D);
    // interactive sends with media go as two messages (prelude, then the interactive) and are never retried.
    const singleMessage = send.kind === 'text' || send.kind === 'payment_link' || send.kind === 'media' || send.kind === 'location'
      || ((send.kind === 'buttons' || send.kind === 'list') && !send.args.media);
    if (singleMessage && run.conversation_id) {
      const conversationId = run.conversation_id;
      return dispatchWithTransientRetry(run.account_id, key, () => whatsappSend(send), {
        source: 'flow', conversationId, providerMessageId: (r) => r.whatsapp_message_id || null,
        // Before the intent is re-claimed: an agent takeover during the wait stops the retry cleanly.
        recheck: () => automatedSendStopReason(run.account_id, conversationId) });
    }
    return dispatchOnce(run.account_id, key, () => whatsappSend(send));
  }
  return instagramFlowSend(key, send, run.id);
}

const WEBCHAT_BUTTONS_MAX = 4;
const WEBCHAT_BUTTON_TITLE_MAX = 40;

/** A flow send as website chat content; a shape the widget cannot show is refused. */
function webchatContent(send: FlowSend): WebchatFlowContent {
  switch (send.kind) {
    case 'text':
      if (send.args.request) throw new ChannelUnavailableError(send.args.request === 'location' ? 'location_request' : 'address_request');
      return { kind: 'text', text: send.args.text };
    case 'buttons': {
      const { bodyText, headerText, footerText, buttons, media } = send.args;
      if (media) throw new ChannelUnavailableError('media_type');
      if (buttons.length < 1 || buttons.length > WEBCHAT_BUTTONS_MAX
        || buttons.some(({ title }) => !title.trim() || [...title].length > WEBCHAT_BUTTON_TITLE_MAX)) throw new ChannelUnavailableError('list');
      return { kind: 'buttons', text: joinText(headerText, bodyText, footerText), buttons: buttons.map(({ id, title }) => ({ id, title })) };
    }
    case 'media': {
      const { kind, link, caption, filename } = send.args;
      if (kind !== 'image' && kind !== 'document') throw new ChannelUnavailableError('media_type');
      return { kind: 'media', media: kind, link, caption, filename };
    }
    default:
      throw new ChannelUnavailableError('interactive');
  }
}

async function webchatFlowSend(key: string, send: FlowSend): Promise<FlowSendResult> {
  const { accountId, conversationId } = send.args;
  const webchat = await import('@/lib/webchat/flow-send');
  if (!webchatFlowsEnabled()) throw new webchat.WebchatFlowRefusal('flows_off');
  await assertBotRepliesEnabled(accountId, conversationId);
  const prepared = await webchat.prepareWebchatFlowMessage(accountId, conversationId, webchatContent(send));
  return dispatchOnce(accountId, key, async (): Promise<FlowSendResult> => {
    await webchat.storeWebchatFlowMessage(accountId, conversationId, key, prepared);
    return { whatsapp_message_id: key, provider_message_id: key };
  });
}

const joinText = (...parts: Array<string | undefined>): string =>
  parts.map((part) => part?.trim()).filter((part): part is string => !!part).join('\n\n');

interface Prepared {
  deliver: (ctx: InstagramSendContext) => Promise<SentMessage>;
  row: { content_type: string; content_text: string | null; interactive_payload?: Record<string, unknown> };
  preview: string;
  /** A media caption goes as a second message under its own intent. */
  caption?: string;
}

const MEDIA_TYPES: Record<string, InstagramMedia['type']> = { image: 'image', video: 'video', audio: 'audio', document: 'file' };

async function prepare(target: InstagramTarget, send: FlowSend, ctx: InstagramSendContext): Promise<Prepared> {
  switch (send.kind) {
    case 'payment_link': {
      const { accountId, conversationId, message, url } = send.args;
      const card = paymentCard(message, url);
      if (!card) return prepare(target, { kind: 'text', args: send.args }, ctx);
      const prepared = await prepare(target, { kind: 'button_template', args: { accountId, conversationId, text: card.text, buttons: card.buttons } }, ctx);
      prepared.row.interactive_payload = paymentCardPayload(card);
      return prepared;
    }
    case 'text': {
      const { text, request } = send.args;
      if (request) throw new ChannelUnavailableError(request === 'location' ? 'location_request' : 'address_request');
      checkInstagramText(target, text, ctx);
      return {
        deliver: (c) => sendInstagramText(target, text, c),
        row: { content_type: 'text', content_text: text },
        preview: text,
      };
    }
    case 'location': throw new ChannelUnavailableError('interactive');
    case 'media': {
      const { kind, caption, filename } = send.args;
      const type = MEDIA_TYPES[kind];
      if (!type) throw new ChannelUnavailableError('media_type');
      const url = await providerMediaUrl(send.args.accountId, send.args.link);
      // Instagram's only document type is a PDF.
      if (type === 'file' && ![filename, send.args.link, url].some((name) => typeof name === 'string' && /\.pdf(?:$|[?#])/i.test(name)))
        throw new ChannelUnavailableError('media_type');
      const media: InstagramMedia = { type, url };
      checkInstagramMedia(target, media, ctx);
      const text = caption?.trim() ? caption : undefined;
      if (text) checkInstagramText(target, text, ctx);
      return {
        deliver: (c) => sendInstagramMedia(target, media, c),
        row: { content_type: kind, content_text: null },
        preview: `[${kind}]`,
        caption: text,
      };
    }
    case 'buttons': {
      const { bodyText, headerText, footerText, buttons } = send.args;
      const text = joinText(headerText, bodyText, footerText);
      const choices: QuickReply[] = buttons.map((button) => ({ title: button.title, payload: button.id }));
      checkInstagramChoices(target, text, choices, ctx);
      return {
        deliver: (c) => sendInstagramChoices(target, text, choices, c),
        row: {
          content_type: 'interactive',
          content_text: bodyText,
          interactive_payload: {
            kind: 'buttons', body: bodyText, buttons: buttons.map(({ id, title }) => ({ id, title })),
            ig: { quick_replies: true },
          },
        },
        preview: bodyText,
      };
    }
    case 'cards': {
      const { cards } = send.args;
      // A picture uploaded here (backlog 254) gets a link Instagram can open; the message keeps our own address.
      const signed = await Promise.all(cards.map(async (card) => (card.imageUrl ? { ...card, imageUrl: await providerMediaUrl(send.args.accountId, card.imageUrl) } : card)));
      checkInstagramCards(target, signed, ctx);
      return {
        deliver: (c) => sendInstagramCards(target, signed, c),
        row: {
          content_type: 'interactive',
          content_text: cards[0]?.title ?? null,
          interactive_payload: {
            kind: 'cards',
            cards: cards.map((card) => ({ title: card.title, subtitle: card.subtitle ?? null, image_url: card.imageUrl ?? null,
              buttons: (card.buttons ?? []).map((b) => ({ type: b.type, title: b.title, ...(b.type === 'postback' ? { id: b.payload } : {}) })) })),
            ig: { generic_template: true },
          },
        },
        preview: cards[0]?.title ?? '[card]',
      };
    }
    case 'button_template': {
      const { text, buttons } = send.args;
      checkInstagramButtonTemplate(target, text, buttons, ctx);
      return {
        deliver: (c) => sendInstagramButtonTemplate(target, text, buttons, c),
        row: {
          content_type: 'interactive',
          content_text: text,
          interactive_payload: {
            kind: 'buttons', body: text,
            buttons: buttons.map((b) => (b.type === 'postback' ? { id: b.payload, title: b.title } : { url: b.url, title: b.title })),
            ig: { button_template: true },
          },
        },
        preview: text,
      };
    }
    case 'list': {
      const { bodyText, headerText, footerText, sections } = send.args;
      const text = joinText(headerText, bodyText, footerText);
      const rows = sections.flatMap((section) => section.rows);
      const choices: QuickReply[] = rows.map((row) => ({ title: row.title, payload: row.id }));
      checkInstagramChoices(target, text, choices, ctx);
      return {
        deliver: (c) => sendInstagramChoices(target, text, choices, c),
        row: {
          content_type: 'interactive',
          content_text: bodyText,
          interactive_payload: {
            kind: 'buttons', body: bodyText, buttons: rows.map(({ id, title }) => ({ id, title })),
            ig: { quick_replies: true },
          },
        },
        preview: bodyText,
      };
    }
  }
}

/**
 * Store the sent message (inside the intent, like the WhatsApp senders) and bump
 * the conversation preview, in one tenant transaction. Meta's echo of this send
 * may already be stored under the same mid; it is replaced by this bot row
 * rather than failing the unique index (which would mark a delivered send 'unknown').
 * Also for the holding reply (lib/inbox/wait-reply.ts).
 */
export async function persist(accountId: string, conversationId: string, sent: SentMessage, row: Prepared['row'], preview: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    // null: another non-echo row already holds this mid; the message was delivered, so the intent stands.
    await storeInstagramSentMessage(tx, {
      accountId,
      conversationId,
      senderType: 'bot',
      senderId: null,
      contentType: row.content_type,
      contentText: row.content_text,
      interactivePayload: row.interactive_payload ?? null,
      messageId: sent.messageId,
    });
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${preview}, last_message_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
  }, getWorkerPrisma());
}

/**
 * A06: Meta says the 24 hours are closed for a run that only a tap on a ref link opened (no message since). Noted on the run, so
 * that runOpenedAt no longer counts the tap: the run ends as with a closed window, without a holding message or a hand-over.
 */
async function tapWindowRefused(accountId: string, conversationId: string, runId: string | undefined): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const tap = await tapOfRun(tx, accountId, conversationId, runId);
    if (!tap) return false;
    const written = await tx.$queryRaw<unknown[]>`SELECT 1 FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid
      AND sender_type='customer' AND created_at > ${tap.at} LIMIT 1`;
    if (written.length) return false;
    await tx.$executeRaw`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,payload)
      VALUES(${accountId}::uuid,${runId}::uuid,'error',NULL,${JSON.stringify(WINDOW_REFUSED)}::jsonb)`;
    return true;
  }, getWorkerPrisma()).catch(() => false);
}

/** Exported for the payment link reminders (payments/link-reminders.ts), which know the chat is on Instagram and are not a flow run. */
export async function instagramFlowSend(key: string, send: FlowSend, runId?: string): Promise<FlowSendResult> {
  const { accountId, conversationId } = send.args;
  await assertBotRepliesEnabled(accountId, conversationId);
  const words = 'bodyText' in send.args ? send.args.bodyText : 'text' in send.args ? send.args.text : null;
  if (typeof words === 'string' && !words.trim() && instagramLimitProtectionEnabled()) throw new BlankMessageError();
  const ctx: InstagramSendContext = { sender: 'automated', now: new Date(), pausable: true };
  // Worker role: the app role cannot read the token.
  const target = await withTenant({ accountId, role: 'owner' },
    (tx) => loadInstagramTarget(tx, accountId, conversationId, runId), getWorkerPrisma());
  const prepared = await prepare(target, send, ctx);

  const result = await dispatchOnce(accountId, key, async (): Promise<FlowSendResult> => {
    if (send.kind === 'payment_link') await send.args.beforeSend?.();
    const sent = await prepared.deliver(ctx);
    await persist(accountId, conversationId, sent, prepared.row, prepared.preview);
    return { whatsapp_message_id: sent.messageId, provider_message_id: sent.messageId };
    // A rule that waited for a limit sends its step again under the same intent.
  }, { retryLimited: heldByLimit }).catch(async (error: unknown) => {
    throw isMetaWindowRefusal(error) && await tapWindowRefused(accountId, conversationId, runId) ? new InstagramError('instagram_window_closed') : error;
  });

  if (prepared.caption) {
    const caption = prepared.caption;
    try {
      await dispatchOnce(accountId, `${key}:caption`, async (): Promise<FlowSendResult> => {
        const sent = await sendInstagramText(target, caption, ctx);
        await persist(accountId, conversationId, sent, { content_type: 'text', content_text: caption }, caption);
        return { whatsapp_message_id: sent.messageId, provider_message_id: sent.messageId };
      });
    } catch {
      // The media already went out, so the step stands; the caption's intent records what happened.
      console.error('[flows] Instagram caption send failed');
    }
  }
  return result;
}

interface MessengerPrepared { content: MessengerContent; row: Prepared['row'] & { media_url?: string }; preview: string; caption?: string }

const optionsPayload = (kind: 'button_template' | 'quick_replies', body: string, buttons: ({ id: string; title: string } | { url: string; title: string })[]) =>
  ({ kind: 'buttons', body, buttons, messenger: { [kind]: true } });

/** A flow send as Messenger content and our own row of it; a shape Messenger cannot carry is refused. */
async function messengerContent(send: FlowSend): Promise<MessengerPrepared> {
  const choices = (body: string, header: string | undefined, footer: string | undefined, options: { id: string; title: string }[], menu = false): MessengerPrepared => {
    const text = joinText(header, body, footer);
    return {
      content: menu ? { text, buttons: options.map(({ id, title }) => ({ type: 'postback', title, payload: id })) }
        : { text, quickReplies: options.map(({ id, title }) => ({ title, payload: id })) },
      row: { content_type: 'interactive', content_text: body,
        interactive_payload: optionsPayload(menu ? 'button_template' : 'quick_replies', body, options.map(({ id, title }) => ({ id, title }))) },
      preview: body,
    };
  };
  switch (send.kind) {
    case 'text': {
      const { text, request } = send.args;
      if (request) throw new ChannelUnavailableError(request === 'location' ? 'location_request' : 'address_request');
      return { content: { text }, row: { content_type: 'text', content_text: text }, preview: text };
    }
    case 'buttons': {
      const { bodyText, headerText, footerText, buttons, media } = send.args;
      if (media) throw new ChannelUnavailableError('media_type');
      return choices(bodyText, headerText, footerText, buttons, send.menu);
    }
    case 'list': {
      const { bodyText, headerText, footerText, sections } = send.args;
      return choices(bodyText, headerText, footerText, sections.flatMap((section) => section.rows));
    }
    case 'button_template': {
      const { text, buttons } = send.args;
      return { content: { text, buttons }, preview: text, row: { content_type: 'interactive', content_text: text,
        interactive_payload: optionsPayload('button_template', text,
          buttons.map((b) => (b.type === 'postback' ? { id: b.payload, title: b.title } : { url: b.url, title: b.title }))) } };
    }
    case 'cards': {
      const { cards } = send.args, title = cards[0]?.title;
      return { content: { cards }, preview: title ?? '[card]', row: { content_type: 'interactive', content_text: title ?? null,
        interactive_payload: { kind: 'cards', messenger: { generic_template: true },
          cards: cards.map((card) => ({ title: card.title, subtitle: card.subtitle ?? null, image_url: card.imageUrl ?? null,
            buttons: (card.buttons ?? []).map((b) => ({ type: b.type, title: b.title, ...(b.type === 'postback' ? { id: b.payload } : {}) })) })) } } };
    }
    case 'media': {
      const { accountId, kind, link, caption, filename } = send.args;
      // Only a file of ours: its type and size are known. Publishing saw no more than the end of its name.
      const own = URL.canParse(link, 'https://none.invalid') ? ownMediaObject(link) : null;
      const [file] = own ? await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ content_type: string; byte_size: bigint }[]>`
        SELECT content_type, byte_size FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${own.bucket} AND object_key=${own.key}
          AND deleted_at IS NULL`, getWorkerPrisma()) : [];
      const type = MEDIA_TYPES[kind];
      if (!type || !file || !messengerMediaAllowed(kind, file.content_type, Number(file.byte_size))) throw new MessengerError('unsupported_media');
      return { content: { type, url: await providerMediaUrl(accountId, link) }, preview: `[${kind}]`, caption: caption?.trim() ? caption : undefined,
        // A document's text is its name, shown in our own chat only (as in the composer).
        row: { content_type: kind, content_text: kind === 'document' ? filename?.trim().slice(0, 255) || null : null, media_url: link } };
    }
    default:
      throw new ChannelUnavailableError('interactive');
  }
}

/** Our row of a message Meta took, inside the intent. Meta's echo may be here first, or come right now: the locks are those of composer-send.ts.
 * `aiGenerated`: an AI reply (lib/ai/messenger-send.ts). */
export async function persistMessenger(accountId: string, conversationId: string, mid: string, { row, preview }: Pick<MessengerPrepared, 'row' | 'preview'>,
  aiGenerated = false): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$queryRaw`SELECT 1 AS one FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`;
    await tx.$executeRaw`DELETE FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND message_id=${mid}
      AND sender_type='agent' AND interactive_payload#>>'{messenger,external_echo}'='true'`;
    await tx.$executeRaw`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,message_id,status,interactive_payload,ai_generated)
      VALUES(${accountId}::uuid,${conversationId}::uuid,'bot',${row.content_type},${row.content_text},${row.media_url ?? null},${mid},'sent',
        ${row.interactive_payload ? JSON.stringify(row.interactive_payload) : null}::jsonb,${aiGenerated})
      ON CONFLICT(conversation_id,message_id) DO NOTHING`;
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${preview}, last_message_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
  }, getWorkerPrisma());
}

async function messengerFlowSend(key: string, send: FlowSend): Promise<FlowSendResult> {
  const { accountId, conversationId } = send.args;
  await assertBotRepliesEnabled(accountId, conversationId);
  const prepared = await messengerContent(send);
  const message = (content: MessengerContent): MessengerSend => ({ accountId, conversationId, sender: 'automated', content });
  const contactId = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    await checkMessengerSend(tx, message(prepared.content));
    if (prepared.caption) await checkMessengerSend(tx, message({ text: prepared.caption }));
    const [chat] = await tx.$queryRaw<{ contact_id: string }[]>`SELECT contact_id::text AS contact_id FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
    return chat.contact_id;
  }, getWorkerPrisma());
  const refusal = await messengerAutomationRefusal(accountId, contactId);
  if (refusal) throw refusal === 'contact_opted_out' ? new ConsentSuppressedError() : new MessengerError('channel_not_supported');

  const deliver = (intent: string, what: MessengerPrepared) => dispatchOnce(accountId, intent, async (): Promise<FlowSendResult> => {
    // Reads the Page, the person and the window once more, just before Meta is asked.
    const { messageId } = await sendMessengerMessage(message(what.content));
    await persistMessenger(accountId, conversationId, messageId, what);
    return { whatsapp_message_id: messageId, provider_message_id: messageId };
  });
  const result = await deliver(key, prepared);
  if (prepared.caption) {
    const text = prepared.caption;
    // Meta can take a minute to fetch the file: a person may have answered meanwhile, or the customer sent STOP.
    const stopped = await automatedSendStopReason(accountId, conversationId) ?? await messengerAutomationRefusal(accountId, contactId).catch(() => 'recheck_failed');
    // The file already went out, so the step stands; the caption's own intent records what happened.
    if (!stopped) await deliver(`${key}:caption`, { content: { text }, row: { content_type: 'text', content_text: text }, preview: text })
      .catch(() => console.error('[flows] Messenger caption send failed'));
  }
  return result;
}
