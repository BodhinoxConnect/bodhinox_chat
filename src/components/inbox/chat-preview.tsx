'use client';

// Preview of a chat (A03, 205): its last 10 messages, read with the thread's own query, and a box for a text reply. The
// chat is not opened, so nothing marks it as read and nobody is told that someone is here or typing.
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Loader2, SendHorizontal } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Textarea } from '@/components/ui/textarea';
import { useSessionClock } from '@/hooks/use-session-clock';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { shouldSendOnEnter } from '@/lib/inbox/composer-keyboard';
import { isUnclearFailure, messageFailureReason, messengerFailure } from '@/lib/inbox/message-failure';
import { loadMessagePage } from '@/lib/inbox/message-history';
import { applyMessageUpdate, confirmedSendUpdate, isTempMessage, mergeFetchedPage, newTempMessageId } from '@/lib/inbox/optimistic-messages';
import { getSessionWindow, latestCustomerMessageAt } from '@/lib/inbox/session';
import { INSTAGRAM_LIMITS, utf8Bytes } from '@/lib/instagram/graph-limits';
import { instagramWindowBanner } from '@/lib/instagram/window';
import { cn } from '@/lib/utils';
import { useMessengerPages } from '@/components/messenger/use-messenger-pages';
import { messengerReply } from '@/lib/messenger/composer';
import { MESSENGER_LIMITS } from '@/lib/messenger/config';
import { WEBCHAT_MAX_TEXT } from '@/lib/webchat/config';
import { customerNameTextLimit } from '@/lib/inbox/customer-name';
import { useCustomerName } from '@/hooks/use-customer-name';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { Bdi } from '@/components/ui/bdi';
import type { Conversation, ConversationChannel, Message } from '@/types';
import { conversationChannel } from './channel-badge';
import { ChannelGlyph } from './channel-glyph';
import { FormattedText, WhatsAppFormatting } from './chat-tools/formatted-text';
import { OptedOutBanner } from './consent';
import { SentAs } from './sent-as';
import { MessageFailure } from './message-failure';
import { failedSendUpdate } from './message-thread';
import { buildReplyPreview } from './reply-quote';

export const PREVIEW_MESSAGES = 10;

/** Whether a free text may go out now: the rules of the thread (24 hours; Instagram and Messenger with their staff window; website chat always). */
export function previewCanReply(channel: ConversationChannel, lastCustomerAt: string | null, humanAgent: boolean, now: number): boolean {
  if (channel === 'webchat') return true;
  if (channel === 'instagram' || channel === 'messenger') return instagramWindowBanner(lastCustomerAt ? new Date(lastCustomerAt) : null, humanAgent, new Date(now)).kind !== 'closed';
  return getSessionWindow(lastCustomerAt, now).active;
}

/** `sentName`: the name customers see above a WhatsApp text (A03, 235); it counts too. */
export function previewTextTooLong(channel: ConversationChannel, text: string, sentName: string | null = null): boolean {
  if (channel === 'instagram') return utf8Bytes(text.trim()) > INSTAGRAM_LIMITS.textBytes;
  return text.trim().length > (channel === 'webchat' ? WEBCHAT_MAX_TEXT : channel === 'messenger' ? MESSENGER_LIMITS.textChars : customerNameTextLimit(sentName));
}

/** One request, never a second one: what became of the message, as the thread shows it. `nameTooLong` says why a text that is too long with the name was refused. */
export async function sendPreviewReply(conversationId: string, text: string, nameTooLong?: (max: number) => string, channel: ConversationChannel = 'whatsapp'): Promise<Partial<Message>> {
  try {
    const res = await authFetch('/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: conversationId, message_type: 'text', content_text: text,
        ...(channel === 'messenger' ? { client_request_id: crypto.randomUUID() } : {}) }),
    });
    const answer = await res.json().catch(() => ({}));
    if (!res.ok && nameTooLong && answer?.code === 'text_too_long_with_name') answer.error = nameTooLong(answer.max_length);
    return res.ok ? confirmedSendUpdate(answer) : failedSendUpdate(answer, res.status, channel);
  } catch {
    return { status: 'failed', failure_reason: 'connection_lost' };
  }
}

/** The message may have reached the customer, so it must not be offered again. */
export function isUnclearSend(update: Partial<Message>, channel: ConversationChannel): boolean {
  if (update.status === 'unknown') return true;
  const reason = update.status === 'failed' ? messageFailureReason({ sender_type: 'agent', ...update } as Message, channel) : null;
  return reason !== null && isUnclearFailure(reason);
}

/** A reply on its way keeps the preview open, so a refused one can put its words back; a hanging one only this long. */
export const PREVIEW_HOLD_MS = 10_000;

/** Where the work goes on in the opened chat: its text box, or its first button where a focused box brings up the keyboard. */
function threadPlace(): HTMLElement | null {
  const thread = document.querySelector('[data-support-area="inbox.thread"]');
  const box = window.matchMedia('(pointer: coarse)').matches ? null : thread?.querySelector<HTMLElement>('[data-support-area="inbox.composer"] textarea:not(:disabled)');
  return box ?? [...(thread?.querySelectorAll<HTMLElement>('[data-thread-channel] button') ?? [])].find((one) => one.offsetParent) ?? null;
}

interface PreviewProps {
  conversation: Conversation;
  name: string;
  /** Grows when something happened in this chat. */
  revision: number;
  humanAgent: boolean;
  /** Viewers read only. */
  canReply: boolean;
  /** With what was typed and not sent. */
  onOpenChat: (text: string) => void;
}

export function ChatPreview({ conversation, onClose, onOpenChat, ...rest }: Omit<PreviewProps, 'conversation'> & { conversation: Conversation | null; onClose: () => void }) {
  const t = useTranslations('FindTools.preview');
  const tChannel = useTranslations('Inbox.channel');
  const channel = conversationChannel(conversation);
  const id = conversation?.id;
  const heldRef = useRef(false);
  const opened = useRef(false);
  useEffect(() => {
    if (!id) return;
    heldRef.current = false;
    opened.current = false;
  }, [id]);
  return (
    <Dialog open={conversation !== null} onOpenChange={(open) => { if (!open && !heldRef.current) onClose(); }}>
      <DialogContent
        data-chat-preview
        // The opened chat, or the row it was asked from; its menu is gone.
        finalFocus={() => (opened.current ? threadPlace() : id ? document.querySelector<HTMLElement>(`button[data-conversation-id="${id}"]`) : null) ?? true}
        className="flex max-h-[85dvh]! flex-col gap-3 overflow-clip! sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2 pe-8">
            <ChannelGlyph channel={channel} title={tChannel(channel)} className="size-4" />
            <span dir="auto" className="truncate">{rest.name}</span>
          </DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        {conversation && <PreviewBody key={conversation.id} conversation={conversation} heldRef={heldRef} {...rest}
          onOpenChat={(text) => {
            opened.current = true;
            onOpenChat(text);
          }} />}
      </DialogContent>
    </Dialog>
  );
}

function PreviewBody({ conversation, name, revision, humanAgent, canReply, heldRef, onOpenChat }: PreviewProps & { heldRef: RefObject<boolean> }) {
  const t = useTranslations('FindTools.preview');
  const tThread = useTranslations('Inbox.messageThread');
  const tComposer = useTranslations('Inbox.composer');
  const tMessenger = useTranslations('Inbox.messenger');
  const tPrimitives = useTranslations('UiPrimitives');
  const tQuote = useTranslations('Inbox.replyQuote');
  const tBubble = useTranslations('Inbox.bubble');
  const tReason = useTranslations('FailureReasons.reasons');
  const tApi = useTranslations('Api');
  const { formatWith } = useWorkspaceTime();
  const now = useSessionClock();
  const id = conversation.id;
  const channel = conversationChannel(conversation);
  const [messages, setMessages] = useState<Message[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  /** The reply takes longer than the preview waits for. */
  const [overdue, setOverdue] = useState(false);
  const busy = useRef(false);
  // The reply that just went out: a read that started before it does not have it yet.
  const sentId = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    void loadMessagePage(createClient(), id, undefined, PREVIEW_MESSAGES)
      .catch(() => ({ data: null }))
      .then(({ data }) => {
        if (cancelled) return;
        // Only replies written here stay beside what was read: a message hidden or cleared since is gone at once.
        if (data) setMessages((prev) => mergeFetchedPage(prev.filter((m) => isTempMessage(m) || m.id === sentId.current), data, id));
        setState((prev) => (data ? 'ready' : prev === 'ready' ? prev : 'failed'));
      });
    return () => {
      cancelled = true;
    };
  }, [id, revision, attempt]);

  const last = messages[messages.length - 1];
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [last?.id, last?.status]);

  const lastCustomerAt = messages.reduce(latestCustomerMessageAt, conversation.last_customer_message_at ?? null);
  const blocked = !!conversation.contact?.blocked_at;
  const { data: workspace, loading } = useWorkspaceChannels();
  const pages = useMessengerPages();
  // Messenger (v2.3-f): read-only without its switch or with a broken Page, and its own Human Agent approval.
  const [messengerOff, setMessengerOff] = useState(false);
  const reply = channel === 'messenger'
    ? messengerReply({ loading: !workspace && loading, on: !!workspace?.messenger && !messengerOff, pageStatus: pages.find((page) => page.id === conversation.messenger_page_id)?.status })
    : 'open';
  // Not known yet: the box stands there, disabled.
  const waiting = reply === 'loading';
  const open = reply === 'open' && previewCanReply(channel, lastCustomerAt, channel === 'messenger' ? workspace?.messenger?.humanAgent === true : humanAgent, now);
  const teamTools = workspace?.teamTools === true;
  const customerName = useCustomerName(canReply && channel === 'whatsapp', id);
  const sentName = customerName.data?.sent_name ?? null;
  const tooLong = previewTextTooLong(channel, text, sentName);

  const send = async () => {
    const content = text.trim();
    // The ref, not the state: two presses can come before the button is drawn as disabled.
    if (!content || tooLong || waiting || busy.current) return;
    busy.current = true;
    setSending(true);
    heldRef.current = true;
    const limit = setTimeout(() => {
      heldRef.current = false;
      setOverdue(true);
    }, PREVIEW_HOLD_MS);
    const temp: Message = {
      id: newTempMessageId(), conversation_id: id, sender_type: 'agent', content_type: 'text', content_text: content, status: 'sending', created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, temp]);
    setText('');
    const update = await sendPreviewReply(id, content, (max) => {
      customerName.reload();
      return tApi('send.tooLongWithName', { max: String(max) });
    }, channel);
    sentId.current = update.id ?? null;
    setMessages((prev) => applyMessageUpdate(prev, temp.id, update));
    if (update.status !== 'sent') {
      // Also said when the window was closed meanwhile.
      const reason = messageFailureReason({ ...temp, ...update } as Message, channel);
      const unclear = isUnclearSend(update, channel);
      const onMessenger = channel === 'messenger' ? messengerFailure(update) : null;
      // Of a text this only means that the channel was switched off meanwhile.
      if (onMessenger === 'channel_not_supported') setMessengerOff(true);
      toast.error(unclear ? `${name}: ${tBubble('failure.unclearAdvice')}`
        : tThread('sendFailed', { reason: onMessenger ? tMessenger(`failure.${onMessenger}`) : reason && reason.id !== 'no_code' && reason.id !== 'unlisted_code' ? tReason(`${reason.id}.title`) : update.error_title ?? tBubble('notDelivered') }));
      // Refused for certain: the words are back in the box, for the member to change or send.
      if (!unclear) setText((typed) => typed || content);
    }
    clearTimeout(limit);
    heldRef.current = false;
    busy.current = false;
    setOverdue(false);
    setSending(false);
  };

  return (
    <WhatsAppFormatting value={channel === 'whatsapp'}>
      <div ref={scroller} role="log" aria-label={t('messages')} aria-busy={state === 'loading'} tabIndex={0} data-preview-messages className="studio-thread slim-scroll border-border min-h-20 flex-1 overflow-y-auto rounded-xl border p-3 focus-visible:outline-2">
        {state === 'loading' && <p role="status" className="text-muted-foreground flex items-center justify-center gap-2 py-10 text-sm"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />{tPrimitives('loading')}</p>}
        {state === 'failed' && <InlineError message={tThread('loadFailed')} onRetry={() => { setState('loading'); setAttempt((n) => n + 1); }} />}
        {state === 'ready' && messages.length === 0 && <p className="text-muted-foreground py-10 text-center text-sm">{tThread('noMessagesYet')}</p>}
        <ol className="space-y-2">
          {messages.slice(-PREVIEW_MESSAGES).map((message) => {
            const ours = message.sender_type !== 'customer';
            return (
              <li key={message.id} data-preview-message={message.id} className={cn('flex flex-col', ours ? 'items-end' : 'items-start')}>
                <div className={cn('max-w-[85%] rounded-2xl px-3 py-1.5', ours ? 'bg-primary/12' : 'bg-muted')}>
                  <span className="sr-only">{ours ? tThread('you') : name}: </span>
                  <p dir="auto" className="customer-text text-sm break-words whitespace-pre-wrap"><FormattedText text={buildReplyPreview(message, tQuote, true)} /></p>
                </div>
                {teamTools && <SentAs message={message} />}
                <span className="text-muted-foreground mt-0.5 px-1 text-[11px] tabular-nums">
                  {message.status === 'sending' ? t('sending') : formatWith(message.created_at, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}
                </span>
                {ours && <MessageFailure message={message} channel={channel} />}
                {message.status === 'unknown' && <p className="text-muted-foreground px-1 text-[11px]">{tBubble('failure.unclearAdvice')}</p>}
              </li>
            );
          })}
        </ol>
      </div>
      {channel === 'whatsapp' && <OptedOutBanner contact={conversation.contact} />}
      {canReply && (open || waiting) && !blocked ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          {sentName && <p id="preview-sent-name" data-composer-name className="text-muted-foreground truncate text-[11px]">{tComposer.rich('nameShown', { name: sentName, bdi: () => <Bdi>{sentName}</Bdi> })}</p>}
          <Textarea
            data-preview-text
            disabled={waiting}
            aria-describedby={sentName ? 'preview-sent-name' : undefined}
            dir="auto"
            rows={2}
            value={text}
            aria-label={tComposer('messageLabel')}
            aria-invalid={tooLong || undefined}
            placeholder={t('placeholder')}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (!shouldSendOnEnter(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) return;
              event.preventDefault();
              void send();
            }}
            className="max-h-32 min-h-14 resize-none"
          />
          <div className="flex items-center justify-end gap-2">
            {tooLong && <p role="alert" className="text-destructive me-auto text-xs">{t('tooLong')}</p>}
            <Button type="button" variant="ghost" disabled={sending && !overdue} onClick={() => onOpenChat(text)} data-preview-open className="pointer-coarse:h-11">{t('openChat')}</Button>
            <Button type="submit" disabled={sending || waiting || !text.trim() || tooLong} data-preview-send className="pointer-coarse:h-11">
              {sending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <SendHorizontal className="size-4 rtl:-scale-x-100" aria-hidden />}
              {tComposer('send')}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex items-center justify-end gap-3">
          {canReply && <p data-preview-closed className="text-muted-foreground me-auto min-w-0 text-sm">{blocked ? tThread('blockedBanner') : reply === 'off' ? tMessenger('readOnly') : reply !== 'open' && reply !== 'loading' ? tMessenger(`failure.${reply}`) : channel === 'messenger' ? tMessenger('windowClosedShort') : tComposer('windowClosedShort')}</p>}
          <Button type="button" disabled={sending && !overdue} onClick={() => onOpenChat(text)} data-preview-open className="pointer-coarse:h-11">{t('openChat')}</Button>
        </div>
      )}
    </WhatsAppFormatting>
  );
}
