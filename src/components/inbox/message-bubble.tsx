'use client';

import { templateMessageView } from '@/lib/whatsapp/template-message-view';
import { cn } from '@/lib/utils';
import type { ConversationChannel, Message, MessageReaction, MessageTemplate } from '@/types';
import { hasKeptContent, isDeletedMessage } from '@/lib/inbox/deleted-message';
import {
  Ban,
  Clock,
  Check,
  CheckCheck,
  XCircle,
  MapPin,
  LayoutTemplate,
  CornerDownLeft,
  CircleHelp,
  ImageOff,
  Link2,
  FileText,
  RotateCw,
  Phone,
  Star,
  Mic,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { ReplyQuote } from './reply-quote';
import { FormattedText } from './chat-tools/formatted-text';
import { KhagaIcon } from '@/components/agents/khaga-icon';
import { MessageFailure } from './message-failure';
import { messageFailureReason, messengerFailure, refusalText } from '@/lib/inbox/message-failure';
import { MessageReactions } from './message-reactions';
import {
  MediaAudioBubble,
  MediaDocumentBubble,
  MediaImageBubble,
  MediaUnavailable,
  MediaVideoBubble,
} from './message-media';
import { InteractivePreview } from '@/components/interactive/interactive-preview';
import { VoiceTranscript } from './transcripts/voice-transcript';
import { MessageTranslation } from './translations/message-translation';
import { useVoicePlayer, VoiceNotePlayer, voiceNoteOf } from './voice-player';
import { cardViews, IgButtonsPreview, IgCardsPreview } from './instagram-template-preview';
import { OrderBubble, orderFromPayload } from '@/components/commerce/orders/order-bubble';
import { ProductInquiryCard } from '@/components/commerce/catalog/product-inquiry-card';
import { ContactCardsBubble } from './contact-card-bubble';
import { isContactCards } from '@/lib/whatsapp/contact-cards';
import { isStickerMessage } from '@/lib/inbox/whatsapp-extras';
import { SentAs } from './sent-as';
import { WhatsAppPayBubble, whatsAppPayFromPayload } from './whatsapp-pay-bubble';
import { useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';

/** The final outcome of automatic retries after Meta rate-limited this send (Batch D). */
export interface MessageRetry {
  attempts: number;
  outcome: 'sent' | 'gave_up' | 'stopped';
}

/**
 * The info line for one final retry-log row, or null for none. An uncertain outcome shows nothing
 * (the message's own 'not confirmed' state covers it), and a different refusal on a retry reads as
 * not sent; 'stopped' is kept for a send that was no longer allowed (pause, suspension, consent).
 */
export function messageRetryFromLog(row: { attempts: number; outcome: MessageRetry['outcome']; reason_code?: string | null }): MessageRetry | null {
  if (row.outcome === 'stopped' && row.reason_code === 'outcome_uncertain') return null;
  if (row.outcome === 'stopped' && row.reason_code === 'refused') return { attempts: row.attempts, outcome: 'gave_up' };
  return { attempts: row.attempts, outcome: row.outcome };
}

/** Our request for permission to call this customer (v2.0-c). */
function CallPermissionRequest({ text }: { text: string }) {
  const t = useTranslations('Calls.permission');
  return (
    <div data-call-permission-request>
      <p className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold opacity-80">
        <Phone className="size-3" aria-hidden />
        {t('requestLabel')}
      </p>
      <p className="customer-text text-sm break-words whitespace-pre-wrap">{text}</p>
    </div>
  );
}

interface MessageBubbleProps {
  message: Message;
  template?: MessageTemplate | null;
  /** Pre-computed quote info for messages that reply to another. */
  reply?: { authorLabel: string; preview: string } | null;
  reactions?: MessageReaction[];
  currentUserId?: string;
  onToggleReaction?: (emoji: string) => void;
  /**
   * Opens the thread's media viewer on this message. Only images and videos
   * call it; omitted when the parent renders no viewer, in which case media
   * stays inline and non-clickable.
   */
  onOpenMedia?: (messageId: string) => void;
  /** The conversation's channel; Instagram media comes from Meta's CDN and can expire. */
  channel?: ConversationChannel;
  /** Instagram: this is the newest message the business sent, so it carries the Sent / Seen line. */
  receipt?: boolean;
  /** Inside <MessageActions>, which owns the row alignment and width cap. */
  wrapped?: boolean;
  /** Automatic retries of this send after a rate limit, when there were any. */
  retry?: MessageRetry;
  /** Opens the template picker from a failed message whose reply window closed. */
  onSendTemplate?: () => void;
  /** Sends a definitely refused text again, on a person's click (v1.3-l). */
  onRetry?: (message: Message) => void;
  /** This failed text already has a newer copy in the chat, so "Send again" is not offered. */
  resent?: boolean;
  /** The member starred this message (A01). */
  starred?: boolean;
  /** WhatsApp with INBOX_WHATSAPP_EXTRAS_ENABLED (A02): stickers as stickers, and "played" on voice messages. */
  extras?: boolean;
  /** INBOX_TEAM_TOOLS_ENABLED (A03, 235): the name the customer saw, beside the time. */
  showSentAs?: boolean;
}

/** The member's own star, beside the time. */
function StarMark() {
  const t = useTranslations('ChatTools');
  return <Star role="img" aria-label={t('starredMark')} data-message-star className="size-3 shrink-0 fill-current text-amber-500" />;
}

/** Instagram's words for a sent message's state (it shows no ticks); null where it shows nothing. */
export function instagramReceipt(status: Message['status']): 'sending' | 'sent' | 'seen' | null {
  if (status === 'sending') return 'sending';
  if (status === 'sent' || status === 'delivered') return 'sent';
  if (status === 'read') return 'seen';
  // failed and unknown have their own lines under the bubble.
  return null;
}

/**
 * "[title] — [details]" for a failed message, or null when the row
 * predates migration 042 / Meta sent no reason. Shared by the status
 * icon's tooltip and the line under the bubble.
 */
/** InteractivePreview with the empty-state labels in the UI language. */
function LocalizedInteractivePreview({
  payload,
}: {
  payload: NonNullable<Message['interactive_payload']>;
}) {
  const t = useTranslations('Interactive');
  // Instagram cards (a flow's or a saved template's generic template) draw as cards.
  const raw = payload as unknown as { kind?: string; cards?: unknown; body?: string; buttons?: { title?: string; url?: string }[]; ig?: unknown };
  if (raw.kind === 'cards') return <IgCardsPreview cards={cardViews(raw.cards)} />;
  // An Instagram button template's link buttons carry a url instead of an action.
  if (raw.kind === 'buttons' && raw.ig && raw.buttons?.some((b) => b.url))
    return <IgButtonsPreview text={raw.body ?? ''} buttons={raw.buttons.map((b) => ({ title: b.title ?? '', link: !!b.url }))} />;
  return (
    <InteractivePreview
      payload={payload}
      showPrelude={false}
      labels={{
        body: t('previewBody'),
        button: t('previewButton'),
        menu: t('previewMenu'),
        link: t('openLink'),
        automation: t('existingAutomation'),
        flow: t('existingFlow'),
        location: t('mediaLocation'),
        file: t('mediaFile'),
        image: t('mediaImage'),
        video: t('mediaVideo'),
      }}
    />
  );
}

function StatusIcon({
  status,
  title,
  uncertainTitle,
}: {
  status: Message['status'];
  /** Tooltip for the failed state: the plain reason. */
  title?: string | null;
  /** Tooltip for an Instagram send whose outcome is unknown. */
  uncertainTitle?: string;
}) {
  switch (status) {
    case 'unknown':
      return (
        <span className="inline-flex" title={uncertainTitle}>
          <CircleHelp className="h-3 w-3 text-amber-500" />
        </span>
      );
    case 'sending':
      return <Clock className="text-muted-foreground h-3 w-3" />;
    case 'sent':
      return <Check className="text-muted-foreground h-3 w-3" />;
    case 'delivered':
      return <CheckCheck className="text-muted-foreground h-3 w-3" />;
    case 'read':
      return <CheckCheck className="h-3 w-3 text-blue-400" />;
    case 'failed':
      return (
        <span className="inline-flex" title={title ?? undefined}>
          <XCircle className="h-3 w-3 text-red-400" />
        </span>
      );
    default:
      return null;
  }
}

/** The fixed Instagram extras stored under interactive_payload.ig, Messenger's under interactive_payload.messenger. */
function igExtras(message: Message): { url?: string; type?: string } | null {
  const payload = message.interactive_payload as unknown;
  if (!payload || typeof payload !== 'object') return null;
  const ig = (payload as { ig?: unknown; messenger?: unknown }).ig ?? (payload as { messenger?: unknown }).messenger;
  if (!ig || typeof ig !== 'object') return null;
  const { url, type } = ig as { url?: unknown; type?: unknown };
  return {
    url: typeof url === 'string' && /^https:\/\//.test(url) ? url : undefined,
    type: typeof type === 'string' ? type : undefined,
  };
}

/** A04 249: the customer changed this message; it shows the new text. Not on one they then deleted. */
function EditedMark({ message, label }: { message: Message; label: string }) {
  if (!message.edited_by_customer_at || isDeletedMessage(message)) return null;
  return <span data-message-edited className="text-muted-foreground text-[11px]">{label}</span>;
}

/** Titles of the quick replies sent under an AI answer on Instagram (flows store theirs as `buttons`). */
function sentQuickReplies(message: Message): string[] {
  const titles = (message.interactive_payload as { quick_replies?: unknown } | null | undefined)?.quick_replies;
  return Array.isArray(titles) ? titles.filter((title): title is string => typeof title === 'string') : [];
}

/**
 * A customer's Instagram or Messenger attachment, shown from Meta's CDN URL. Those URLs
 * expire (mirroring is deferred), so a failed load says the media is no longer
 * available on Instagram instead of showing a broken element.
 */
function InstagramMediaBubble({ message, t, tc, channel, onOpen }: {
  channel: 'instagram' | 'messenger';
  message: Message; t: ReturnType<typeof useTranslations>; tc: ReturnType<typeof useTranslations>;
  /** Opens the photo viewer on this message, as for WhatsApp photos. */
  onOpen?: () => void;
}) {
  const [broken, setBroken] = useState(false);
  const player = useVoicePlayer();
  const url = message.media_url!;
  if (broken) {
    return (
      <div className="bg-muted/40 text-muted-foreground flex items-center gap-2 rounded-lg px-3 py-2 text-xs">
        <ImageOff className="h-4 w-4 shrink-0" />
        <span>{tc(channel === 'messenger' ? 'messengerMediaUnavailable' : 'mediaUnavailable')}</span>
      </div>
    );
  }
  switch (message.content_type) {
    case 'image': {
      const image = (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={t('imageAlt')}
          referrerPolicy="no-referrer"
          className="max-h-64 max-w-60 rounded-lg object-contain"
          onError={() => setBroken(true)}
        />
      );
      return onOpen ? (
        <button type="button" onClick={onOpen} aria-label={t('viewImage')}
          className="block w-fit cursor-zoom-in rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {image}
        </button>
      ) : image;
    }
    case 'video':
      return (
        <video src={url} controls preload="metadata" className="max-h-64 max-w-60 rounded-lg" onError={() => setBroken(true)} />
      );
    case 'audio':
      if (player) return <VoiceNotePlayer player={player} note={voiceNoteOf(message)} onGone={() => setBroken(true)} />;
      return <audio src={url} controls preload="metadata" className="max-w-60" onError={() => setBroken(true)} />;
    default:
      return (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
          className="inline-flex items-center gap-2 text-sm underline-offset-2 hover:underline"
        >
          <FileText className="h-4 w-4 shrink-0" />
          <span className="truncate">{message.content_text || tc(channel)}</span>
        </a>
      );
  }
}

/** The message with, under a customer's, its automatic translation (v3.4-c). A deleted text takes it along, and an edited one no longer matches it. */
function MessageContent(props: Parameters<typeof MessageBody>[0]) {
  const { message } = props;
  const translated = message.sender_type === 'customer' && !!message.content_text && !message.edited_by_customer_at
    && (!isDeletedMessage(message) || hasKeptContent(message));
  return <><MessageOriginal {...props} />{translated && <MessageTranslation messageId={message.id} />}</>;
}

/** The message's content; a deleted message the workspace keeps (left-c) shows it under a small label. */
function MessageOriginal(props: Parameters<typeof MessageBody>[0]) {
  // v3.0-h: the customer used "Message business" on a catalogue product; the card sits above their text.
  const inquiry = props.message.sender_type === 'customer' && !!props.message.referred_product_retailer_id && !isDeletedMessage(props.message);
  if (inquiry) {
    return (
      <div className="flex flex-col gap-1.5">
        <ProductInquiryCard messageId={props.message.id} />
        <MessageBody {...props} />
      </div>
    );
  }
  if (!hasKeptContent(props.message)) return <MessageBody {...props} />;
  return (
    <div data-message-deleted-kept className="flex flex-col gap-0.5">
      <span className="inline-flex items-center gap-1 text-[11px] italic opacity-80">
        <Ban className="size-3 shrink-0" aria-hidden />
        {props.t('deletedByCustomerKept')}
      </span>
      <MessageBody {...props} />
    </div>
  );
}

function MessageBody({
  message,
  template,
  t,
  tc,
  isAgent,
  onOpenMedia,
  channel,
  extras,
}: {
  message: Message;
  template?: MessageTemplate | null;
  t: ReturnType<typeof useTranslations>;
  /** Inbox.channel translator (Instagram bubbles). */
  tc: ReturnType<typeof useTranslations>;
  /** Used to distinguish outbound template badges. */
  isAgent: boolean;
  onOpenMedia?: (messageId: string) => void;
  channel?: ConversationChannel;
  extras?: boolean;
}) {
  // v1.1-r: deleted for everyone; the content is gone. Takes the bubble's own text colour.
  if (isDeletedMessage(message) && !hasKeptContent(message)) {
    return (
      <span data-message-deleted className="inline-flex items-center gap-1 italic opacity-80">
        <Ban className="size-3.5 shrink-0" aria-hidden />
        {t(message.deleted_by_customer_at ? 'deletedByCustomer' : 'deletedInPhoneApp')}
      </span>
    );
  }

  // Passed to the media bubbles as a no-arg callback; `undefined` when the
  // parent wired up no viewer, which is what makes them non-clickable.
  const openMedia = onOpenMedia ? () => onOpenMedia(message.id) : undefined;

  if (
    (channel === 'instagram' || channel === 'messenger') &&
    message.sender_type === 'customer' &&
    message.media_url &&
    ['image', 'video', 'audio', 'document'].includes(message.content_type)
  ) {
    return message.content_type === 'audio'
      ? <><InstagramMediaBubble message={message} t={t} tc={tc} channel={channel} /><VoiceTranscript messageId={message.id} /></>
      : <InstagramMediaBubble message={message} t={t} tc={tc} channel={channel} onOpen={openMedia} />;
  }

  switch (message.content_type) {
    case 'story_reply': {
      const story = igExtras(message)?.url;
      return (
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground inline-flex items-center gap-1 text-[11px] font-medium">
            <CornerDownLeft className="h-3 w-3 rtl:-scale-x-100" />
            {story ? (
              <a href={story} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="hover:underline">
                {tc('storyReply')}
              </a>
            ) : (
              tc('storyReply')
            )}
          </span>
          {message.content_text && (
            <p className="customer-text text-sm break-words whitespace-pre-wrap"><FormattedText text={message.content_text} /></p>
          )}
        </div>
      );
    }

    case 'share': {
      const link = igExtras(message)?.url;
      return (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground inline-flex items-center gap-1 text-xs">
            <Link2 className="h-3.5 w-3.5 shrink-0" />
            {link ? (
              <a href={link} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="truncate hover:underline">
                {tc('share')}
              </a>
            ) : (
              tc('share')
            )}
          </span>
          {message.content_text && (
            <p className="customer-text text-sm break-words whitespace-pre-wrap"><FormattedText text={message.content_text} /></p>
          )}
        </div>
      );
    }

    case 'unsupported':
      return (
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground text-xs italic">{tc(channel === 'messenger' ? 'messengerUnsupported' : 'unsupported')}</p>
          {message.content_text && (
            <p className="customer-text text-sm break-words whitespace-pre-wrap"><FormattedText text={message.content_text} /></p>
          )}
        </div>
      );

    case 'text':
      return (
        <p className="customer-text text-sm break-words whitespace-pre-wrap">
          <FormattedText text={message.content_text} />
        </p>
      );

    case 'image':
      return (
        <div>
          {message.media_url ? (
            <MediaImageBubble message={message} onOpen={openMedia} sticker={extras && isStickerMessage(message)} t={t} />
          ) : (
            <MediaUnavailable label={t(extras && isStickerMessage(message) ? 'sticker' : 'photo')} t={t} />
          )}
          {message.content_text && (
            <p className="customer-text mt-1 text-sm break-words whitespace-pre-wrap">
              <FormattedText text={message.content_text} />
            </p>
          )}
        </div>
      );

    case 'video':
      return (
        <div>
          {message.media_url ? (
            <MediaVideoBubble message={message} onOpen={openMedia} t={t} />
          ) : (
            <MediaUnavailable label={t('video')} t={t} />
          )}
          {message.content_text && (
            <p className="customer-text mt-1 text-sm break-words whitespace-pre-wrap">
              <FormattedText text={message.content_text} />
            </p>
          )}
        </div>
      );

    case 'audio':
      return (
        <div>
          {message.media_url ? (
            <>
              <MediaAudioBubble message={message} t={t} />
              {message.sender_type === 'customer' && <VoiceTranscript messageId={message.id} />}
            </>
          ) : (
            <MediaUnavailable label={t('audio')} t={t} />
          )}
        </div>
      );

    case 'document':
      if (!message.media_url) {
        return (
          <MediaUnavailable
            label={message.content_text || t('document')}
            t={t}
          />
        );
      }
      return <MediaDocumentBubble message={message} t={t} />;

    case 'template': {
      const view = templateMessageView(message, template ?? null);
      // Keep the template name for legacy messages without a saved body.
      return (
        <div>
          <span
            className={cn(
              'mb-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium',
              isAgent
                ? 'studio-message-badge bg-primary/10 text-primary'
                : 'bg-primary/20 text-primary'
            )}
          >
            <LayoutTemplate className="h-3 w-3" />
            {t('template')}
          </span>
          {view.header?.type === 'text' && (
            <p className="customer-text mt-1 text-sm font-semibold break-words whitespace-pre-wrap">
              {view.header.text}
            </p>
          )}
          {view.header &&
            view.header.type !== 'text' &&
            (view.header.url ? (
              view.header.type === 'image' ? (
                <MediaImageBubble
                  message={{ ...message, media_url: view.header.url }}
                  t={t}
                />
              ) : view.header.type === 'video' ? (
                <MediaVideoBubble
                  message={{ ...message, media_url: view.header.url }}
                  t={t}
                />
              ) : (
                <MediaDocumentBubble
                  message={{ ...message, media_url: view.header.url }}
                  t={t}
                />
              )
            ) : (
              <MediaUnavailable
                label={t(
                  view.header.type === 'image' ? 'photo' : view.header.type
                )}
                t={t}
              />
            ))}
          {message.content_text ? (
            <p className="customer-text mt-1 text-sm break-words whitespace-pre-wrap">
              <FormattedText text={message.content_text} />
            </p>
          ) : (
            message.template_name && (
              <p className="mt-1 text-sm break-words italic opacity-80">
                {message.template_name}
              </p>
            )
          )}
          {view.footer && (
            <p className="customer-text mt-2 text-xs break-words whitespace-pre-wrap opacity-70">
              {view.footer}
            </p>
          )}
          {view.buttons.length > 0 && (
            <div className="mt-2 space-y-1 border-t border-current/20 pt-2">
              {view.buttons.map((button, index) => (
                <div
                  key={index}
                  className="rounded border border-current/20 px-3 py-1 text-center text-xs"
                >
                  {button.text}
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }

    case 'location':
      return (
        <div className="flex items-center gap-2 text-sm">
          <MapPin className="text-muted-foreground h-4 w-4 shrink-0" />
          <span>{message.content_text || t('locationShared')}</span>
        </div>
      );

    case 'interactive': {
      // Contact cards, sent or received (A02); before the button preview, which reads any other payload.
      if (isContactCards(message.interactive_payload)) return <ContactCardsBubble contacts={message.interactive_payload.contacts} />;
      // Three cases share content_type='interactive':
      //  - OUTBOUND with payload (composer / automation / Flow send after
      //    migration 035): render the buttons/list as they appear on the phone.
      //  - INBOUND tap (customer chose an option, sender_type='customer'):
      //    no payload; show the tapped option's title with a reply affordance
      //    so agents can tell it's a tap, not the customer typing.
      //  - OUTBOUND with NO payload (legacy bot/Flow sends from before
      //    migration 035 backfilled the column): show the body text plainly —
      //    it is our own message, NOT a customer tap.
      const pay = message.sender_type !== 'customer' ? whatsAppPayFromPayload(message.interactive_payload) : null;
      if (pay) return <WhatsAppPayBubble payload={pay} />;
      // A request for permission to call (v2.0-c).
      if (message.sender_type !== 'customer' && (message.interactive_payload as { kind?: unknown } | null | undefined)?.kind === 'call_permission_request') {
        return <CallPermissionRequest text={message.content_text ?? ''} />;
      }
      // A customer's address-form reply stores its fields here too; show its text instead.
      if (message.interactive_payload && message.sender_type !== 'customer') {
        return (
          <LocalizedInteractivePreview payload={message.interactive_payload} />
        );
      }
      // A cart sent from the catalogue (its items are in interactive_payload.order).
      if (message.sender_type === 'customer' && orderFromPayload(message.interactive_payload)) {
        return <OrderBubble payload={message.interactive_payload} />;
      }
      if (message.sender_type === 'customer') {
        return (
          <div className="flex flex-col gap-0.5">
            <span className="text-muted-foreground inline-flex items-center gap-1 text-[11px] font-medium">
              <CornerDownLeft className="h-3 w-3 rtl:-scale-x-100" />
              {t('buttonReply')}
            </span>
            <p className="customer-text text-sm break-words whitespace-pre-wrap">
              {message.content_text ? <FormattedText text={message.content_text} /> : t('interactiveReply')}
            </p>
          </div>
        );
      }
      return (
        <p className="customer-text text-sm break-words whitespace-pre-wrap">
          {message.content_text ? <FormattedText text={message.content_text} /> : t('interactiveReply')}
        </p>
      );
    }

    default:
      return (
        <p className="customer-text text-sm break-words whitespace-pre-wrap">
          {message.content_text ? <FormattedText text={message.content_text} /> : t('unsupported')}
        </p>
      );
  }
}

export function MessageBubble({
  message,
  template,
  reply,
  reactions,
  currentUserId,
  onToggleReaction,
  onOpenMedia,
  channel,
  receipt,
  wrapped = false,
  retry,
  onSendTemplate,
  onRetry,
  resent,
  starred,
  extras,
  showSentAs,
}: MessageBubbleProps) {
  const t = useTranslations('Inbox.bubble');
  const tReason = useTranslations('FailureReasons.reasons');
  const tc = useTranslations('Inbox.channel');

  const isAgent =
    message.sender_type === 'agent' || message.sender_type === 'bot';
  const { formatWith } = useWorkspaceTime();
  const time = formatWith(message.created_at, { hour: 'numeric', minute: '2-digit' });
  const tMessenger = useTranslations('Inbox.messenger');
  const messengerCode = channel === 'messenger' ? messengerFailure(message) : null;
  const uncertainText = channel === 'messenger' ? tMessenger('failure.delivery_uncertain') : tc('deliveryUncertain');
  const failure = isAgent ? messageFailureReason(message, channel ?? 'whatsapp') : null;
  const formatter = useFormatter();
  // Tap the bubble for a small card with its delivery state and full date
  // (AiSensy's message info); a tap elsewhere or Escape closes it.
  const [infoOpen, setInfoOpen] = useState(false);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const toggleInfo = (event: React.MouseEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest('a, button, video, audio, [role="button"]')) return;
    if (window.getSelection()?.toString()) return;
    setInfoOpen((open) => !open);
  };
  useEffect(() => {
    if (!infoOpen) return;
    const close = (event: PointerEvent) => {
      if (!bubbleRef.current?.contains(event.target as Node)) setInfoOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setInfoOpen(false); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [infoOpen]);
  const fullTime = formatter.dateTime(new Date(message.created_at), { dateStyle: 'medium', timeStyle: 'short' });
  // Hover (with a short delay) or tap opens the card; leaving the message closes it.
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearHover = () => { if (hoverTimer.current) clearTimeout(hoverTimer.current); hoverTimer.current = null; };
  useEffect(() => clearHover, []);
  const hoverIn = (event: React.PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    clearHover();
    hoverTimer.current = setTimeout(() => setInfoOpen(true), 250);
  };
  const hoverOut = (event: React.PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    clearHover();
    setInfoOpen(false);
  };
  // The delivery steps: each one reached is lit, with the time WhatsApp reported it.
  const stepTime = (iso: string | null | undefined) =>
    iso ? formatter.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' }) : undefined;
  const stepTimes = { sent: stepTime(message.sent_at) ?? fullTime, delivered: stepTime(message.delivered_at), read: stepTime(message.read_at) };
  const STEPS = ['sent', 'delivered', 'read'] as const;
  const reached = ({ sending: -1, unknown: -1, failed: 0, sent: 0, delivered: 1, read: 2 } as Record<string, number>)[message.status] ?? 0;
  const played = !!extras && !!message.played_at;
  // A sticker stands on the chat itself, without a bubble.
  const bare = !!extras && !reply && !!message.media_url && isStickerMessage(message) && !isDeletedMessage(message);
  type InfoRow = { key: string; icon: React.ReactNode; label: string; time?: string; lit: boolean };
  const baseInfoRows: InfoRow[] = !isAgent
    ? [{ key: 'received', icon: <CheckCheck className="h-3 w-3" />, label: t('info.received'), time: fullTime, lit: true }]
    : message.status === 'sending' || message.status === 'unknown'
      ? [{ key: message.status, icon: <StatusIcon status={message.status} />, label: t(`info.${message.status}`), time: fullTime, lit: true }]
      : [
          ...STEPS.map((step, index) => ({
            key: step,
            icon: step === 'sent' ? <Check className="h-3 w-3" /> : <CheckCheck className={cn('h-3 w-3', step === 'read' && index <= reached && 'text-blue-500')} />,
            label: t(`info.${step}`),
            time: stepTimes[step],
            lit: index <= reached,
          // Messenger (v2.3-f) tells us neither delivered nor read.
          })).filter((row) => (message.status !== 'failed' && channel !== 'messenger') || row.key === 'sent'),
          ...(played ? [{ key: 'played', icon: <Mic className="h-3 w-3 text-blue-500" />, label: t('info.played'), time: stepTime(message.played_at), lit: true }] : []),
          ...(message.status === 'failed'
            ? [{ key: 'failed', icon: <XCircle className="h-3 w-3 text-red-500" />, label: t('info.failed'), lit: true }]
            : []),
        ];
  // One more line when the send was retried automatically after a rate limit.
  const infoRows: InfoRow[] = isAgent && retry && retry.attempts > 0
    ? [...baseInfoRows, {
        key: 'retry',
        icon: <RotateCw className="h-3 w-3" />,
        label: retry.outcome === 'sent' ? t('info.retrySent', { count: retry.attempts })
          : retry.outcome === 'gave_up' ? t('info.retryFailed', { count: retry.attempts })
          : t('info.retryStopped'),
        lit: true,
      }]
    : baseInfoRows;

  if (channel === 'instagram') {
    // Instagram's own look: round bubbles, the time on hover (and for screen readers),
    // and Sent / Seen under the newest outgoing message instead of ticks.
    const state = isAgent && receipt ? instagramReceipt(message.status) : null;
    const quickReplies = isAgent ? sentQuickReplies(message) : [];
    return (
      <div className={cn('flex flex-col', !wrapped && 'max-w-[85%] @xl:max-w-[min(65%,40rem)]', isAgent ? 'ms-auto items-end' : 'me-auto items-start')}>
        <div
          title={time}
          className={cn('ig-message relative px-3 py-2 leading-snug', isAgent ? 'ig-message-outgoing' : 'ig-message-incoming')}
        >
          {reply && <ReplyQuote authorLabel={reply.authorLabel} preview={reply.preview} />}
          <MessageContent message={message} template={template} t={t} tc={tc} isAgent={isAgent} onOpenMedia={onOpenMedia} channel={channel} />
          <span className="sr-only">{time}</span>
        </div>
        {quickReplies.length > 0 && (
          <ul data-quick-replies className="mt-1 flex flex-wrap justify-end gap-1">
            {quickReplies.map((title, index) => (
              <li key={index} className="border-border text-muted-foreground rounded-full border px-2.5 py-1 text-xs leading-none">{title}</li>
            ))}
          </ul>
        )}
        {(message.ai_generated || state || starred || message.edited_by_customer_at) && (
          <div className="mt-0.5 flex items-center gap-1 px-2">
            {message.ai_generated && (
              <span className="ig-message-badge inline-flex items-center gap-1 rounded-full bg-orange-50 py-px pe-1.5 ps-0.5 text-[10px] leading-none font-semibold text-orange-800 ring-1 ring-orange-200 dark:bg-orange-500/10 dark:text-orange-200 dark:ring-orange-500/30"
                data-khaga-badge title={t('aiBadgeTitle')}>
                <KhagaIcon className="size-3.5" />
                {t('aiBadge')}
              </span>
            )}
            {starred && <StarMark />}
            <EditedMark message={message} label={t('edited')} />
            {state && <span className="text-muted-foreground text-[11px]" data-receipt={state}>{t(`igReceipt.${state}`)}</span>}
          </div>
        )}
        {failure && <MessageFailure message={message} channel={channel} className="px-2" />}
        {isAgent && message.status === 'unknown' && (
          <p data-delivery-uncertain className="mt-0.5 px-2 text-[10px] leading-tight text-amber-700 dark:text-amber-400">{uncertainText}</p>
        )}
        {reactions && reactions.length > 0 && onToggleReaction && (
          <MessageReactions reactions={reactions} currentUserId={currentUserId} onToggle={onToggleReaction} />
        )}
      </div>
    );
  }

  // Row alignment + width cap are owned by <MessageActions> so its hover
  // group matches the bubble's content area, not the full row.
  return (
    <div ref={bubbleRef} onPointerEnter={hoverIn} onPointerLeave={hoverOut} data-support-redact="" className={cn('relative flex flex-col', isAgent ? 'items-end' : 'items-start')}>
      <div
        onClick={toggleInfo}
        className={cn(
          'relative cursor-pointer rounded-[18px] leading-relaxed transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] active:scale-[0.96] motion-reduce:transition-none',
          infoOpen && 'scale-[1.02]',
          !bare && 'studio-message px-3 py-2',
          !bare && (isAgent
            ? 'studio-message-outgoing bg-primary text-primary-foreground rounded-ee-md'
            : 'bg-muted text-foreground rounded-es-md')
        )}
      >
        {reply && (
          <ReplyQuote authorLabel={reply.authorLabel} preview={reply.preview} />
        )}
        <MessageContent
          message={message}
          template={template}
          t={t}
          tc={tc}
          isAgent={isAgent}
          onOpenMedia={onOpenMedia}
          channel={channel}
          extras={extras}
        />
        {/* Identify replies generated by the auto-reply bot. */}
        {message.ai_generated && (
          <div className={cn('mt-1 flex items-center gap-1', isAgent ? 'justify-end' : 'justify-start')}>
            <span
              className="studio-message-badge inline-flex items-center gap-1 rounded-full bg-orange-50 py-px pe-1.5 ps-0.5 text-[10px] leading-none font-semibold text-orange-800 ring-1 ring-orange-200 dark:bg-orange-500/10 dark:text-orange-200 dark:ring-orange-500/30"
              data-khaga-badge
              title={t('aiBadgeTitle')}
            >
              <KhagaIcon className="size-3.5" />
              {t('aiBadge')}
            </span>
          </div>
        )}
        <span className="sr-only">{time}</span>
      </div>
      {/* The card opens under this line; on a failed message under the whole message, so it never covers "Send again". */}
      <div data-message-time className={cn(!failure && 'relative', 'flex items-center gap-1 px-1 pt-1', isAgent ? 'justify-end' : 'justify-start')}>
        {starred && <StarMark />}
        {showSentAs && <SentAs message={message} />}
        <EditedMark message={message} label={t('edited')} />
        <span aria-hidden className="text-muted-foreground text-[11px] tabular-nums">{time}</span>
        {isAgent && (
          <StatusIcon status={message.status} title={failure && (messengerCode ? tMessenger(`failure.${messengerCode}`) : refusalText(message, failure) ?? tReason(`${failure.id}.title`))} uncertainTitle={uncertainText} />
        )}
        {isAgent && played && <Mic role="img" aria-label={t('info.played')} data-message-played className="h-3 w-3 text-blue-400" />}
        <div
          data-message-info
          role="status"
          aria-hidden={!infoOpen}
          className={cn(
            'bg-popover text-popover-foreground ring-border/60 absolute top-full z-20 mt-1 min-w-48 rounded-lg px-3 py-2 text-[11px] whitespace-nowrap shadow-[0_2px_12px_rgba(0,0,0,0.12)] ring-1 transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none',
            isAgent ? 'end-0 origin-top-right rtl:origin-top-left' : 'start-0 origin-top-left rtl:origin-top-right',
            infoOpen ? 'translate-y-0 scale-100 opacity-100' : 'pointer-events-none -translate-y-1 scale-75 opacity-0'
          )}
        >
          <ul className="space-y-1.5">
            {infoRows.map((row) => (
              <li key={row.key} data-info-step={row.key} className={cn('flex items-center gap-2', !row.lit && 'opacity-40')}>
                <span className="text-muted-foreground inline-flex w-3 justify-center">{row.icon}</span>
                <span className="font-semibold">{row.label}</span>
                {row.time && <span className="text-muted-foreground ms-auto ps-3 tabular-nums">{row.time}</span>}
              </li>
            ))}
          </ul>
        </div>
      </div>
      {isAgent && (
        <MessageFailure message={message} channel={channel ?? 'whatsapp'} className="px-1" onSendTemplate={onSendTemplate} onRetry={onRetry} resent={resent} />
      )}
      {isAgent && message.status === 'unknown' && (
        <p
          data-delivery-uncertain
          className="mt-0.5 px-1 text-[10px] leading-tight text-amber-700 dark:text-amber-400"
        >
          {uncertainText}
        </p>
      )}
      {reactions && reactions.length > 0 && onToggleReaction && (
        <MessageReactions
          reactions={reactions}
          currentUserId={currentUserId}
          onToggle={onToggleReaction}
        />
      )}
    </div>
  );
}
