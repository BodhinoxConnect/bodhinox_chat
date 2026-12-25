'use client';

// A01 (227): choose up to 5 WhatsApp chats with an open window and send the selected messages, one request at a time
// (runForward). Every step keeps its state on screen; nothing here ever sends a step again.
import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, CircleHelp, Clock, Loader2, Minus, Search, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { authFetch } from '@/lib/auth/client';
import { MAX_FORWARD_CHATS, runForward, type ForwardState, type ForwardStep } from '@/lib/inbox/forward';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { safeName } from '@/lib/ui/bidi';
import { cn } from '@/lib/utils';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
import type { Conversation, Message } from '@/types';
import { fetchListPage } from '../inbox-list-api';
import { buildReplyPreview } from '../reply-quote';
import { forwardRefusedBy } from './chat-tools-api';

const DEBOUNCE_MS = 350;
type Chats = { query: string; rows: Conversation[]; cursor: string | null; status: 'ready' | 'error' };

export const forwardListParams = (q: string) =>
  new URLSearchParams({ scope: 'whatsapp', session: 'current', limit: '30', ...(q ? { q } : {}) }).toString();

const stepKey = (step: { conversationId: string; messageId: string }) => `${step.conversationId}|${step.messageId}`;

export function ForwardDialog({ messages, onClose }: {
  /** 1 to 10, oldest first. */
  messages: readonly Message[];
  /** `started`: at least one send was tried. */
  onClose: (started: boolean) => void;
}) {
  const t = useTranslations('ChatTools');
  const tThread = useTranslations('Inbox.messageThread');
  const tReason = useTranslations('FailureReasons.reasons');
  const tSearch = useTranslations('InboxSearch');
  const tUi = useTranslations('UiPrimitives');
  const [open, setOpen] = useState(true);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [chats, setChats] = useState<Chats | null>(null);
  const [retry, setRetry] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [chosen, setChosen] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [steps, setSteps] = useState<ForwardStep[] | null>(null);
  const [running, setRunning] = useState(false);
  const [reasons, setReasons] = useState<ReadonlyMap<string, ReturnType<typeof forwardRefusedBy>>>(() => new Map());
  const started = useRef(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  useEffect(() => {
    let cancelled = false;
    fetchListPage(forwardListParams(query))
      .then((page) => { if (!cancelled) setChats({ query, rows: page.conversations, cursor: page.nextCursor, status: 'ready' }); })
      .catch(() => { if (!cancelled) setChats({ query, rows: [], cursor: null, status: 'error' }); });
    return () => { cancelled = true; };
  }, [query, retry]);

  const nameOf = (chat: Conversation) => safeName(chat.contact?.name) || (chat.contact ? contactHandle(chat.contact) : '') || tSearch('unknownContact');
  const toggle = (chat: Conversation) => setChosen((prev) => {
    const next = new Map(prev);
    if (!next.delete(chat.id) && next.size < MAX_FORWARD_CHATS) next.set(chat.id, nameOf(chat));
    return next;
  });
  const loadMore = async () => {
    if (!chats?.cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await fetchListPage(forwardListParams(chats.query), chats.cursor);
      setChats((prev) => (prev?.query === chats.query ? {
        ...prev, cursor: page.nextCursor,
        rows: [...prev.rows, ...page.conversations.filter((c) => !prev.rows.some((row) => row.id === c.id))],
      } : prev));
    } catch {
      setChats((prev) => (prev ? { ...prev, status: 'error' } : prev));
    } finally {
      setLoadingMore(false);
    }
  };

  const send = async () => {
    if (started.current || !chosen.size) return;
    started.current = true;
    const controller = new AbortController();
    abort.current = controller;
    setRunning(true);
    await runForward({
      messageIds: messages.map((message) => message.id),
      conversationIds: [...chosen.keys()],
      signal: controller.signal,
      onChange: setSteps,
      send: async (body) => {
        const res = await authFetch('/api/whatsapp/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) {
          const answer = await res.clone().json().catch(() => null);
          const reason = forwardRefusedBy(answer, res.status);
          setReasons((prev) => new Map(prev).set(stepKey({ conversationId: body.conversation_id, messageId: body.forward_message_id }), reason));
        }
        return res;
      },
    });
    setRunning(false);
  };

  const close = () => {
    // While it sends, Stop is the way out: closing would hide what became of the messages.
    if (running) return;
    setOpen(false);
    onClose(started.current);
  };
  const reasonText = (step: ForwardStep): string | null => {
    const reason = step.state === 'failed' ? reasons.get(stepKey(step)) : null;
    if (!reason) return null;
    return 'key' in reason ? t(`forward.${reason.key}` as 'forward.gone') : 'reason' in reason ? tReason(`${reason.reason}.title` as 'connection_lost.title') : reason.words;
  };
  const count = (state: ForwardState) => steps?.filter((step) => step.state === state).length ?? 0;
  const page = chats?.query === query ? chats : null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent showCloseButton={!running} data-forward-dialog className="flex max-h-[80vh] flex-col gap-3 sm:max-w-md">
        <DialogTitle>{t('forward.title')}</DialogTitle>
        {!steps && !running ? (
          <>
            <DialogDescription className="text-muted-foreground text-xs">{t('forward.hint')} {t('forward.effect')}</DialogDescription>
            <label className="border-border bg-background focus-within:ring-ring/50 flex h-9 shrink-0 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2 pointer-coarse:h-11">
              <Search className="text-muted-foreground size-4 shrink-0" aria-hidden />
              <input
                type="search"
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder={t('forward.search')}
                aria-label={t('forward.search')}
                maxLength={100}
                className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none! pointer-coarse:text-base"
              />
            </label>
            {chosen.size > 0 && (
              <ul className="flex shrink-0 flex-wrap gap-1.5">
                {[...chosen].map(([id, name]) => (
                  <li key={id} className="bg-primary/10 text-primary inline-flex max-w-full items-center gap-1 rounded-full ps-2.5 text-xs font-medium">
                    <Bdi className="max-w-40 truncate">{name}</Bdi>
                    <button
                      type="button"
                      onClick={() => setChosen((prev) => { const next = new Map(prev); next.delete(id); return next; })}
                      aria-label={t('forward.remove', { name })}
                      className="hover:bg-primary/15 inline-flex size-7 items-center justify-center rounded-full focus-visible:outline-2 pointer-coarse:size-11"
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="-mx-1 min-h-40 flex-1 overflow-y-auto px-1" aria-busy={!page}>
              {!page && (
                <p role="status" className="flex justify-center py-10">
                  <Loader2 className="text-muted-foreground size-5 animate-spin" aria-hidden />
                  <span className="sr-only">{tUi('loading')}</span>
                </p>
              )}
              {page?.status === 'error' && <InlineError onRetry={() => { setChats(null); setRetry((n) => n + 1); }} />}
              {page?.status === 'ready' && page.rows.length === 0 && <p className="text-muted-foreground py-10 text-center text-sm">{t('forward.noChats')}</p>}
              <ul>
                {page?.rows.map((chat) => {
                  const name = nameOf(chat);
                  const blocked = !!chat.contact?.blocked_at;
                  const on = chosen.has(chat.id);
                  const disabled = blocked || (!on && chosen.size >= MAX_FORWARD_CHATS);
                  return (
                    <li key={chat.id}>
                      <label className={cn('flex min-h-11 items-center gap-3 rounded-xl px-2 py-1.5', disabled ? 'opacity-50' : 'hover:bg-muted cursor-pointer')}>
                        <Checkbox checked={on} disabled={disabled} onCheckedChange={() => toggle(chat)} />
                        <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold', avatarTone(chat.contact?.name || name))}>{initials(name)}</span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          {/* The name itself is cut, at its own end: a Latin name on an Arabic page keeps its start. */}
                          <Bdi className="max-w-full self-start truncate text-sm font-medium">{name}</Bdi>
                          {blocked && <span className="text-muted-foreground text-xs">{tThread('blockedBanner')}</span>}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
              {page?.status === 'ready' && page.cursor && (
                <div className="flex justify-center py-2">
                  <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>{tSearch('loadMore')}</Button>
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center justify-between gap-3">
              <span role="status" className="text-muted-foreground text-xs tabular-nums">{t('forward.chosen', { count: chosen.size, max: MAX_FORWARD_CHATS })}</span>
              <span className="flex gap-2">
                <Button type="button" variant="outline" onClick={close}>{tThread('cancel')}</Button>
                <Button type="button" disabled={chosen.size === 0} onClick={() => void send()}>{t('forward.send')}</Button>
              </span>
            </div>
          </>
        ) : (
          <ForwardProgress
            steps={steps ?? []}
            running={running}
            nameOf={(id) => chosen.get(id) ?? ''}
            messages={messages}
            reasonText={reasonText}
            sent={count('sent')}
            unclear={count('unclear')}
            onStop={() => abort.current?.abort()}
            onDone={close}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

const STATE_ICON: Record<ForwardState, { icon: typeof Check; className: string }> = {
  waiting: { icon: Clock, className: 'text-muted-foreground' },
  sending: { icon: Loader2, className: 'text-primary animate-spin' },
  sent: { icon: Check, className: 'text-emerald-600 dark:text-emerald-400' },
  failed: { icon: CircleAlert, className: 'text-destructive' },
  unclear: { icon: CircleHelp, className: 'text-amber-600 dark:text-amber-400' },
  not_sent: { icon: Minus, className: 'text-muted-foreground' },
};

/** What became of every message in every chat. */
export function ForwardProgress({ steps, running, nameOf, messages, reasonText, sent, unclear, onStop, onDone }: {
  steps: readonly ForwardStep[];
  running: boolean;
  nameOf: (conversationId: string) => string;
  messages: readonly Message[];
  reasonText: (step: ForwardStep) => string | null;
  sent: number;
  unclear: number;
  onStop: () => void;
  onDone: () => void;
}) {
  const t = useTranslations('ChatTools');
  const tQuote = useTranslations('Inbox.replyQuote');
  const [stopping, setStopping] = useState(false);
  const chats = [...new Set(steps.map((step) => step.conversationId))];
  return (
    <>
      <p role="status" className="text-muted-foreground text-xs tabular-nums">{t('forward.progress', { sent, total: steps.length })}</p>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {chats.map((id) => (
          <section key={id} aria-label={nameOf(id)}>
            <h4 className="truncate text-[13px] font-semibold"><Bdi>{nameOf(id)}</Bdi></h4>
            <ul className="mt-1 space-y-1">
              {steps.filter((step) => step.conversationId === id).map((step) => {
                const { icon: Icon, className } = STATE_ICON[step.state];
                const message = messages.find((m) => m.id === step.messageId);
                const reason = reasonText(step);
                return (
                  <li key={step.messageId} data-forward-step={step.state} className="flex items-start gap-2 text-[13px]">
                    <Icon className={cn('mt-0.5 size-4 shrink-0 motion-reduce:animate-none', className)} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="customer-text block truncate">{message ? buildReplyPreview(message, tQuote) : ''}</span>
                      <span className="text-muted-foreground block text-xs">{t(`forward.state.${step.state}`)}{reason ? ` · ${reason}` : ''}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
      {!running && unclear > 0 && <p role="alert" className="shrink-0 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">{t('forward.unclearAdvice')}</p>}
      <div className="flex shrink-0 justify-end">
        {running
          ? <Button type="button" variant="outline" disabled={stopping} onClick={() => { setStopping(true); onStop(); }}>{t('stop')}</Button>
          : <Button type="button" onClick={onDone}>{t('forward.done')}</Button>}
      </div>
    </>
  );
}
