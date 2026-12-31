'use client';

// Closing a chat with a reason (A04, 229): the one window "Why is this chat closed?" for the button and the E key in the
// chat, a row's menu and several chats at once. The inbox holds one useChatClosing; whoever closes a chat gives it the save
// to run. Feature absent or mode "off": the save runs at once and no window opens. A reason counts only once the server took it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { firstFocus } from '@/components/ui/window-focus';
import { authFetch } from '@/lib/auth/client';
import type { CloseReason, CloseReasonMode } from '@/lib/inbox/close-reasons-contract';
import { cn } from '@/lib/utils';

export type CloseRefusal = 'close_reason_required' | 'invalid_close_reason';
/** 'failed': the save has already said so. The two others are the server's codes; this file deals with them. */
export type CloseResult = 'done' | 'failed' | CloseRefusal;
type Save = (reasonId: string | null) => Promise<CloseResult>;
/** The mode, and the reasons in use in the workspace's order. */
export interface CloseReasonList { mode: CloseReasonMode; reasons: CloseReason[] }

/** The refusals the window can answer; every other code is an ordinary failure. */
export const closeResultOf = (code: unknown): Exclude<CloseResult, 'done'> =>
  code === 'close_reason_required' || code === 'invalid_close_reason' ? code : 'failed';

/** Asking makes sense: always when a reason is required, otherwise only while there is one to choose. */
export const asksReason = (list: CloseReasonList | null): boolean =>
  list !== null && (list.mode === 'compulsory' || (list.mode === 'ask' && list.reasons.length > 0));

export async function loadCloseReasons(): Promise<CloseReasonList> {
  const res = await authFetch('/api/inbox/close-reasons', { cache: 'no-store' });
  if (!res.ok) throw new Error(`close reasons ${res.status}`);
  const body = (await res.json()) as CloseReasonList;
  return { mode: body.mode, reasons: body.reasons.filter((reason) => !reason.archived) };
}

export interface CloseTarget {
  /** Whose chat, or how many chats: said in the window. */
  name?: string;
  count?: number;
  /** The open chat it was asked in: the window goes when another chat opens. */
  chatId?: string;
  /** Where the focus goes back to when what had it is gone (a menu). */
  back?: string;
  /** Called just before the window opens. */
  onWindow?: () => void;
}

export interface ChatClosing {
  /** Closing opens the window, as far as known. */
  asks: boolean;
  /** Runs the save, with a reason where the workspace asks for one. True once closed, false when cancelled or failed. */
  close: (target: CloseTarget, save: Save) => Promise<boolean>;
}

/** Closing as it is without the feature. */
export const PLAIN_CLOSING: ChatClosing = { asks: false, close: async (_, save) => (await save(null)) === 'done' };

interface Ask {
  target: CloseTarget;
  save: Save;
  opener: Element | null;
  end: (closed: boolean) => void;
  /** Null: could not be loaded. */
  list: CloseReasonList | null;
  required: boolean;
  loading: boolean;
  /** The reason being saved, null for none; undefined while nothing is saved. */
  saving?: string | null;
  note?: CloseRefusal;
}

export function useChatClosing(on: boolean, openChatId: string | null) {
  const known = useRef<CloseReasonList | null>(null);
  const reading = useRef<Promise<CloseReasonList | null> | null>(null);
  const [asks, setAsks] = useState(false);
  const current = useRef<Ask | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const show = useCallback((next: Ask | null) => {
    current.current = next;
    setAsk(next);
  }, []);
  // Asked after every wait: the chat it is about may no longer be the open one.
  const openChat = useRef(openChatId);
  useEffect(() => { openChat.current = openChatId; }, [openChatId]);
  const elsewhere = useCallback((target: CloseTarget) => target.chatId !== undefined && target.chatId !== openChat.current, []);

  /** Reads mode and reasons again; null when that failed, and then what was known stays. */
  const read = useCallback(() => {
    reading.current ??= loadCloseReasons().then((list) => {
      known.current = list;
      setAsks(asksReason(list));
      return list;
    }).catch(() => null).finally(() => { reading.current = null; });
    return reading.current;
  }, []);
  // Read with the inbox, so that closing itself needs no further request, and when the member comes back to the tab. Not at
  // every resync of the inbox: those also come by themselves, again and again.
  useEffect(() => {
    if (!on) return;
    void read();
    const back = () => { if (document.visibilityState === 'visible') void read(); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [on, read]);

  const finish = useCallback((closed: boolean) => {
    const open = current.current;
    if (!open) return;
    show(null);
    open.end(closed);
    // The next window shows what was changed meanwhile.
    void read();
  }, [read, show]);

  const pick = useCallback(async (reasonId: string | null) => {
    const open = current.current;
    if (!open || open.loading || open.saving !== undefined) return;
    show({ ...open, saving: reasonId, note: undefined });
    const result = await open.save(reasonId).catch(() => 'failed' as const);
    if (result === 'done') return finish(true);
    // Another chat was opened during the save, when the window could not go.
    if (elsewhere(open.target)) return finish(false);
    const rest = { ...open, note: undefined, saving: undefined };
    if (result === 'failed') return show(rest);
    const required = result === 'close_reason_required' || open.required;
    const shown = { ...rest, loading: true, required, note: result };
    show(shown);
    const list = await read();
    // Cancelled meanwhile: that window has ended, and another one may be open.
    if (current.current !== shown) return;
    show({ ...shown, list, required: list ? list.mode === 'compulsory' : required, loading: false });
  }, [elsewhere, finish, read, show]);

  const retry = useCallback(async () => {
    const open = current.current;
    if (!open || open.loading || open.saving !== undefined) return;
    const shown = { ...open, loading: true };
    show(shown);
    const list = await read();
    if (current.current !== shown) return;
    show({ ...open, list, required: list ? list.mode === 'compulsory' : open.required, loading: false });
    // Nothing to ask after all: close as without the window.
    if (list && !asksReason(list)) void pick(null);
  }, [pick, read, show]);

  const cancel = useCallback(() => {
    if (current.current?.saving === undefined) finish(false);
  }, [finish]);

  const close = useCallback<ChatClosing['close']>(async (target, save) => {
    if (current.current) return false;
    const opener = document.activeElement;
    let list = on ? known.current ?? (await read()) : null;
    if (elsewhere(target)) return false;
    let refused = false;
    if (!on || (list && !asksReason(list))) {
      const result = await save(null);
      if (result === 'done' || result === 'failed') return result === 'done';
      // The setting was changed meanwhile, or the inbox does not know yet that reasons are asked for.
      refused = true;
      const again = read();
      // Another chat is open: this one ends here, not after the read, when its own chat may be open again.
      if (elsewhere(target)) return false;
      list = await again;
    }
    if (current.current || elsewhere(target)) return false;
    target.onWindow?.();
    return new Promise<boolean>((end) => show({
      target, save, opener, end, list, loading: false,
      required: list ? list.mode === 'compulsory' : refused || known.current?.mode === 'compulsory',
      note: refused ? 'close_reason_required' : undefined,
    }));
  }, [elsewhere, on, read, show]);

  // An alert or link can open another chat under the window: a reason must never be meant for the wrong one.
  useEffect(() => {
    const chatId = current.current?.target.chatId;
    if (chatId && chatId !== openChatId) cancel();
  }, [openChatId, cancel]);

  const closing = useMemo<ChatClosing>(() => ({ asks: on && asks, close }), [on, asks, close]);
  return { closing, window: <CloseReasonDialog ask={ask} onPick={(id) => void pick(id)} onRetry={() => void retry()} onCancel={cancel} /> };
}

/** Back to what had the focus; a menu or bar that is gone gives it to the chat's row, or the first one. */
function focusBack(ask: Ask | null): HTMLElement | boolean {
  if (!ask) return true;
  if (ask.opener === document.body) return false;
  if (ask.opener instanceof HTMLElement && ask.opener.isConnected) return ask.opener;
  for (const place of [ask.target.back, '.studio-conversation-list [data-conversation-id]']) {
    const found = place ? document.querySelector<HTMLElement>(place) : null;
    if (found) return found;
  }
  return true;
}

function CloseReasonDialog({ ask, onPick, onRetry, onCancel }: { ask: Ask | null; onPick: (reasonId: string | null) => void; onRetry: () => void; onCancel: () => void }) {
  const last = useRef<Ask | null>(null);
  useEffect(() => {
    if (ask) last.current = ask;
  }, [ask]);
  return (
    <Dialog open={ask !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent showCloseButton={false} initialFocus={firstFocus} finalFocus={() => focusBack(last.current)} data-close-reason-window
        // Enter still held down from the button that opened the window must not choose the first reason.
        onKeyDown={(event) => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}
        data-support-area="inbox.close-reason" className="flex flex-col gap-0 overflow-hidden! p-0 sm:max-w-sm">
        {ask && <CloseReasonAsk ask={ask} onPick={onPick} onRetry={onRetry} onCancel={onCancel} />}
      </DialogContent>
    </Dialog>
  );
}

function CloseReasonAsk({ ask, onPick, onRetry, onCancel }: { ask: Ask; onPick: (reasonId: string | null) => void; onRetry: () => void; onCancel: () => void }) {
  const t = useTranslations('Inbox.closeReason');
  const tSettings = useTranslations('inboxSettings.closeReasons');
  const tKit = useTranslations('UiPrimitives');
  const tNewMessage = useTranslations('Inbox.newMessage');
  const tTranscripts = useTranslations('InboxTranscripts');
  const { target, list, saving } = ask;
  const many = target.count !== undefined && target.count !== 1;
  const reasons = list?.reasons ?? [];
  // Busy buttons keep the focus: a disabled one would drop it.
  const busy = ask.loading || saving !== undefined;
  return (
    <>
      <div className="px-4 pt-4 pb-3">
        <DialogTitle className="pe-0 text-[17px] font-semibold">{t(many ? 'titleMany' : 'title')}</DialogTitle>
        <DialogDescription className="mt-0.5 truncate text-[13px]">
          {many ? t('chats', { count: target.count!, shown: String(target.count) }) : target.name ? <Bdi>{target.name}</Bdi> : t('choose')}
        </DialogDescription>
      </div>
      <div role="alert" className="text-[13px] leading-5">
        {!list && !ask.loading && <p className="px-4 pb-3" data-close-reason-failed>{tSettings('loadFailed')}</p>}
        {list && ask.note && !ask.loading && <p className="px-4 pb-3" data-close-reason-note>{t(ask.note === 'invalid_close_reason' ? 'archived' : 'required')}</p>}
      </div>
      {list ? reasons.length > 0 && <ReasonList key={reasons.map((reason) => reason.id).join()} reasons={reasons} saving={saving} busy={busy} onPick={onPick} />
        : (
          <div className="px-4 pb-4">
            <Button type="button" variant="outline" className="pointer-coarse:min-h-11" aria-disabled={busy} onClick={onRetry} data-close-reason-retry>
              {ask.loading && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}
              {tTranscripts('tryAgain')}
            </Button>
          </div>
        )}
      <p role="status" className="sr-only">{busy ? tKit('loading') : ''}</p>
      <div className="border-border flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 py-3">
        <Button type="button" variant="ghost" className="pointer-coarse:min-h-11" aria-disabled={saving !== undefined} onClick={onCancel} data-close-reason-cancel>{tNewMessage('cancel')}</Button>
        {!ask.required && (
          <Button type="button" variant="outline" className="pointer-coarse:min-h-11" aria-disabled={busy} onClick={() => onPick(null)} data-close-reason-skip>
            {saving === null && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}
            {t('skip')}
          </Button>
        )}
      </div>
    </>
  );
}

/** One press chooses and closes. The list is one Tab stop; the arrows, Home and End move in it. */
function ReasonList({ reasons, saving, busy, onPick }: { reasons: CloseReason[]; saving?: string | null; busy: boolean; onPick: (reasonId: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  // A list that replaces another (a reason is gone, or loading worked at last) takes the focus the old one lost.
  useEffect(() => {
    const active = document.activeElement;
    if (active === document.body || active?.getAttribute('data-slot') === 'dialog-content') box.current?.querySelector('button')?.focus();
  }, []);
  const onKeyDown = (event: React.KeyboardEvent) => {
    const to = { ArrowDown: Math.min(at + 1, reasons.length - 1), ArrowUp: Math.max(at - 1, 0), Home: 0, End: reasons.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    box.current?.querySelectorAll('button')[to]?.focus();
  };
  const t = useTranslations('Inbox.closeReason');
  return (
    <div ref={box} role="group" aria-label={t('choose')} aria-busy={busy} onKeyDown={onKeyDown} className="border-border min-h-0 flex-1 overflow-y-auto overscroll-contain border-t p-1.5">
      {reasons.map((reason, i) => (
        <button key={reason.id} type="button" tabIndex={i === at ? 0 : -1} aria-disabled={busy} onFocus={() => setAt(i)} onClick={() => onPick(reason.id)} data-close-reason={reason.id}
          className={cn('hover:bg-muted focus-visible:bg-muted flex min-h-11 w-full items-center gap-3 rounded-xl px-2.5 py-2 text-start text-[15px] focus-visible:outline-2 focus-visible:-outline-offset-2', busy && saving !== reason.id && 'opacity-60')}>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]"><Bdi>{reason.name}</Bdi></span>
          {saving === reason.id && <Loader2 className="text-muted-foreground size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}
        </button>
      ))}
    </div>
  );
}
