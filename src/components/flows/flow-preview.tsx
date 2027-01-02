'use client';

/**
 * Phone preview of the flow being edited, floating over the canvas: a dark
 * WhatsApp chat or, for an Instagram flow, a light Instagram Direct thread (Stage 1; Stage 2 adds the
 * comment reply, private reply, cards and link buttons). Plays the live
 * editor state (unsaved edits included) through the pure simulator in
 * `@/lib/flows/preview`: bot bubbles on the left, the customer's taps
 * and answers on the right, grey notes for silent steps.
 *
 * Nothing here sends, saves or calls an API — it is a local walk over
 * the builder's nodes. Common placeholders (`{{contact.name}}`, `{{vars.email}}`…) show a
 * highlighted sample value, as ManyChat's preview does; any other placeholder is shown as written.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { CalendarDays, CheckCheck, ClipboardList, ExternalLink, FileText, Image as ImageIcon, List, MapPin, MessageCircle, Music, RotateCcw, SendHorizontal, Video, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useAuth } from '@/hooks/use-auth';
import { addDays, dateBounds, offersDateTaps, readDateAnswer, todayIn } from '@/lib/flows/date-answer';
import { choose, PREVIEW_STEP_LIMIT, startPreview, type PreviewMessage, type PreviewState } from '@/lib/flows/preview';
import { useFlowEditor } from './flow-editor-state';
import { useProductCards } from './use-product-cards';
import { useFollowGateV2Enabled } from './triggers/ig-post-picker';
import { PHONE_SKIN, PhoneAvatar, PhoneFrame, phoneChannelOf, phoneSubtitleKey, type PhoneChannel } from './phone-frame';

/** 2026-12-24 as a customer types it, 24/12/2026 (the date check reads both). */
const typedDay = (day: string) => day.split('-').reverse().join('/');

const VAR_PLACEHOLDER = /\{\{\s*vars\.([a-z0-9_]+)\s*(?:\|([^}]*))?\}\}/gi;

/**
 * The Preview fills in the answers the tester gave ("Thanks, Asha!"). A saved answer it has not
 * collected yet shows its fallback, else stays as written; contact and workspace values stay as written.
 */
const PREVIEW_OPTIONS = {
  interpolate: (text: string, vars: Readonly<Record<string, string>>) =>
    text.replace(VAR_PLACEHOLDER, (whole, key: string, fallback?: string) =>
      Object.hasOwn(vars, key) && vars[key] !== '' ? vars[key] : fallback !== undefined ? fallback.trim() : whole),
};

/**
 * `floating`: over the canvas, left of its tools. Otherwise (the Simple
 * builder, whose settings must stay usable) a column beside the view.
 */
export function FlowPreview({ onClose, floating = true, startAt = null }: { onClose: () => void; floating?: boolean; startAt?: string | null }) {
  const t = useTranslations('Flows.builder.preview');
  const { account } = useAuth();
  const { state, channelScope } = useFlowEditor();
  const followTries = useFollowGateV2Enabled() === true;
  const productCard = useProductCards(state.nodes, channelScope);
  const options = { ...PREVIEW_OPTIONS, followTries, productCard };

  // Restart whenever the flow's content changes, or the product of a card is known — but not on canvas
  // drags, which only move positions.
  const signature = useMemo(
    () => JSON.stringify([followTries, state.entry_node_id, state.nodes.map((n) => [n.node_key, n.node_type, n.config,
      n.node_type === 'send_product' ? productCard?.(String(n.config.product_retailer_id ?? '').trim()) : undefined])]),
    [followTries, state.entry_node_id, state.nodes, productCard]
  );
  // Opened from a card's eye: start at that step while it exists; Restart goes back to it.
  const from = startAt && state.nodes.some((n) => n.node_key === startAt) ? startAt : state.entry_node_id;
  const [run, setRun] = useState<PreviewState>(() => startPreview(state.nodes, from, options));
  const [seen, setSeen] = useState(signature);
  if (seen !== signature) {
    setSeen(signature);
    setRun(startPreview(state.nodes, from, options));
  }
  const restart = () => setRun(startPreview(state.nodes, from, options));

  const [answer, setAnswer] = useState('');
  const [openList, setOpenList] = useState<number | null>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const fitScale = useFitScale(asideRef, true);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [run.messages.length]);

  const pick = (id: string, text?: string) => {
    setOpenList(null);
    setCalendarOpen(false);
    setAnswer('');
    setRun((current) => choose(current, id, text));
  };

  // The bubble the customer is answering: the newest message from the
  // node the preview is waiting on. Only its buttons / list are live.
  const activeId = run.waiting ? [...run.messages].reverse().find((m) => m.nodeKey === run.at)?.id : undefined;
  const waiting = run.waiting;
  // A Date question with taps: Today / Tomorrow / Pick a date, as the live chat will send them.
  const atNode = run.at ? run.nodes.find((n) => n.node_key === run.at) : undefined;
  const dateAnswer = waiting?.kind === 'text' && atNode?.node_type === 'collect_input' && atNode.config.validation === 'date'
    ? readDateAnswer(atNode.config as Record<string, unknown>) : null;
  const dateTaps = dateAnswer && offersDateTaps(dateAnswer) ? dateAnswer : null;
  const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const bounds = dateTaps ? dateBounds(dateTaps, today) : {};

  const phone = phoneChannelOf(channelScope);
  const skin = PHONE_SKIN[phone];
  // Choices the customer makes outside a bubble: a branch, a simulated share or timeout, a typed answer.
  const footer = (waiting?.kind === 'branch' || (waiting && waiting.simulate.length > 0) || waiting?.kind === 'text') ? (
    <div className="flex flex-col gap-2">
      {waiting?.kind === 'branch' && (
        <>
          <p className={cn('text-xs', skin.muted)}>{t('chooseBranch')}</p>
          <div className="flex flex-wrap gap-1.5">
            {waiting.options.map((o) => (
              <button key={o.id} type="button" onClick={() => pick(o.id)} className={phoneChip(phone)}>{branchLabel(o.id, o.label, t)}</button>
            ))}
          </div>
        </>
      )}
      {waiting && waiting.simulate.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {waiting.simulate.map((o) => (
            <button key={o.id} type="button" onClick={() => pick(o.id)} className={cn(phoneChip(phone), 'border-dashed')}>
              {o.id === 'share'
                ? t(run.nodes.find((n) => n.node_key === run.at)?.node_type === 'ask_location' ? 'simulate.shareLocation' : 'simulate.shareMedia')
                : t(o.id === 'submit' ? 'simulate.submitForm' : o.id === 'timeout' ? 'simulate.timeout' : 'simulate.exhausted')}
            </button>
          ))}
        </div>
      )}
      {dateTaps && (
        <div className="flex flex-col gap-1.5" data-date-taps="">
          <div className="flex flex-wrap gap-1.5">
            {dateTaps.quick.map((q) => (
              <button key={q} type="button" onClick={() => pick('text', typedDay(addDays(today, q === 'today' ? 0 : 1)))} className={phoneChip(phone)}>
                {t(q)}
              </button>
            ))}
            {/* Instagram and Messenger have no calendar: they type any other day. */}
            {dateTaps.calendar && phone === 'whatsapp' && (
              <button type="button" aria-expanded={calendarOpen} onClick={() => setCalendarOpen((v) => !v)} className={cn(phoneChip(phone), 'inline-flex items-center gap-1')}>
                <CalendarDays className="h-3.5 w-3.5" aria-hidden />{t('pickDate')}
              </button>
            )}
          </div>
          {calendarOpen && (
            // WhatsApp's calendar screen, in short: one day picker inside the same bounds the live chat will use.
            <label className={cn('flex flex-col gap-1 rounded-xl p-2.5 text-xs', skin.field)}>
              <span className={skin.muted}>{t('calendarLabel')}</span>
              <input type="date" min={bounds.min} max={bounds.max} autoFocus
                className="h-9 rounded-lg bg-transparent px-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary"
                onChange={(e) => { if (e.target.value) pick('text', typedDay(e.target.value)); }} />
            </label>
          )}
        </div>
      )}
      {waiting?.kind === 'text' && (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (answer.trim()) pick('text', answer);
          }}
        >
          <input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder={t('answerPlaceholder')} aria-label={t('answerPlaceholder')} autoFocus
            className={cn('h-9 min-w-0 flex-1 rounded-full px-3.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary',
              skin.field)} />
          <button type="submit" disabled={!answer.trim()} aria-label={t('send')}
            className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white disabled:opacity-40', phone === 'whatsapp' ? 'bg-[#00a884]' : 'bg-[#3797f0]')}>
            <SendHorizontal className="h-4 w-4" />
          </button>
        </form>
      )}
    </div>
  ) : undefined;

  return (
    // A handset beside the builder; on a phone it covers the editor.
    <aside data-support-area="automation.flow-builder.preview"
      ref={asideRef}
      // Slides in from the right when opened. The phone fits the height it has (fitScale), so neither the canvas nor the Simple builder column scrolls.
      className={cn('animate-in fade-in-0 slide-in-from-right-8 duration-300 ease-out motion-reduce:animate-none absolute inset-0 z-30 flex flex-col items-center gap-2.5 overflow-y-auto bg-background/70 p-4 backdrop-blur-sm [justify-content:safe_center] sm:justify-start sm:p-0 sm:backdrop-blur-none',
        // Clear of the canvas's "+ Add step" (31–75px from the right, panel margin included), with a 25px gap.
        floating ? 'sm:inset-auto sm:bottom-4 sm:right-[100px] sm:top-4 sm:overflow-visible sm:bg-transparent sm:pl-14'
          : 'sm:static sm:shrink-0 sm:overflow-visible sm:border-l sm:border-border sm:bg-card-2 sm:py-4 sm:pr-4 sm:pl-[4.5rem]')}
      aria-label={t('title')}
      data-preview-channel={phone}
    >
      {/* The preview's own small bar above the phone: its name, Restart and Close. From 640px wide they sit left of the phone instead. */}
      <div className={cn('flex w-[304px] max-w-full shrink-0 items-center gap-1 rounded-full border border-border/70 bg-card/95 py-1 pr-1 pl-3.5 shadow-sm backdrop-blur', 'sm:hidden')}>
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">{t('title')}</span>
        <button type="button" onClick={restart} title={t('restart')} className={PREVIEW_TOOL}>
          <RotateCcw className="size-3.5" aria-hidden />{t('restart')}
        </button>
        <button type="button" onClick={onClose} aria-label={t('close')} title={t('close')} className={cn(PREVIEW_TOOL, 'w-8 justify-center px-0')}>
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {/* The phone takes the scaled room, so nothing below it scrolls. */}
      <div className="relative shrink-0" style={fitScale < 1 ? { width: PHONE_W * fitScale, height: PHONE_H * fitScale } : undefined}>
      {/* From 640px wide: Close and Restart as round buttons beside the phone's top-left edge. */}
        <div className="absolute top-0 -left-14 hidden flex-col gap-2 sm:flex">
          <button type="button" onClick={onClose} aria-label={t('close')} title={t('close')} className={SIDE_TOOL}>
            <X className="size-4" aria-hidden />
          </button>
          <button type="button" onClick={restart} aria-label={t('restart')} title={t('restart')} className={SIDE_TOOL}>
            <RotateCcw className="size-4" aria-hidden />
          </button>
        </div>
      <div style={fitScale < 1 ? { transform: `scale(${fitScale})`, transformOrigin: 'top left', width: PHONE_W } : undefined}>
      <PhoneFrame
        channel={phone}
        title={account?.name || t('phoneBusiness')}
        subtitle={t(phoneSubtitleKey(channelScope))}
        footer={footer}
        live
      >
        {run.messages.length === 0 && <p className={cn('px-4 py-8 text-center text-xs', skin.muted)}>{t('empty')}</p>}
        <PhoneThread
          messages={run.messages}
          channel={phone}
          t={t}
          activeId={activeId}
          openList={openList}
          onToggleList={(id) => setOpenList((v) => (v === id ? null : id))}
          // Buttons line up with waiting.options; list rows carry their own ids.
          onPickButton={(i) => {
            const option = waiting?.options[i];
            if (option) pick(option.id);
          }}
          onPickRow={(id) => pick(id)}
        />
        {run.ended && run.messages.length > 0 && <p className={cn('pt-2 text-center text-[11px]', skin.muted)}>{t('ended')}</p>}
        <div ref={endRef} />
      </PhoneFrame>
      </div>
      </div>
    </aside>
  );
}

/** The handset's size (phone-frame.tsx); on the canvas it scales down as a whole to fit a short window. */
export const PHONE_W = 304;
export const PHONE_H = 636;
/** Close and Restart beside the phone on the canvas. */
const SIDE_TOOL = 'inline-flex size-10 items-center justify-center rounded-full border border-border/70 bg-card/95 text-muted-foreground shadow-sm backdrop-blur transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary';

/**
 * From 640px wide (the canvas and the Simple builder column) the whole phone scales to the room it has, so the column never scrolls.
 * Its proportions stay the same; at full height it is its normal size.
 */
export function useFitScale(ref: RefObject<HTMLElement | null>, on: boolean): number {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const wide = window.matchMedia('(min-width: 640px)');
    const update = () => {
      const style = getComputedStyle(el);
      // Room for the phone: the column less its padding and any label above the phone (marked data-fit-reserve).
      let room = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      el.querySelectorAll<HTMLElement>(':scope > [data-fit-reserve]').forEach((item) => { room -= item.offsetHeight + (parseFloat(style.rowGap) || 0); });
      setScale(wide.matches ? Math.max(0.5, Math.min(1, room / PHONE_H)) : 1);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    wide.addEventListener('change', update);
    return () => { observer.disconnect(); wide.removeEventListener('change', update); };
  }, [ref, on]);
  return on ? scale : 1;
}

/** Restart and Close in the preview's bar: small soft buttons, 44px tall on touch phones. */
const PREVIEW_TOOL = 'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:h-11';

const phoneChip = (channel: PhoneChannel) => cn('rounded-full border px-3 py-1.5 text-xs font-medium transition-colors', PHONE_SKIN[channel].choice);

/** Sample values for the placeholders most messages use; the keys are lower-case, without spaces. */
const SAMPLE_VALUES: Record<string, string> = {
  'contact.name': 'Priya', 'contact.first_name': 'Priya', 'contact.last_name': 'Sharma', 'name': 'Priya',
  'vars.name': 'Priya', 'contact.phone': '+91 98765 43210', 'vars.phone': '+91 98765 43210',
  'contact.email': 'priya@example.com', 'vars.email': 'priya@example.com', 'vars.company': 'Acme Traders',
};

/** `text` with known placeholders swapped for plain sample values. */
export const sampleText = (text: string) => text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key: string) => SAMPLE_VALUES[key.toLowerCase()] ?? whole);

/** `text` with known placeholders swapped for highlighted sample values. */
export function withSamples(text: string): ReactNode {
  const parts = text.split(/(\{\{\s*[\w.]+\s*\}\})/g);
  if (parts.length === 1) return text;
  return parts.map((part, i) => {
    const key = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(part)?.[1]?.toLowerCase();
    const sample = key ? SAMPLE_VALUES[key] : undefined;
    if (!sample) return part;
    return (
      <span key={i} title={part} data-sample={key}
        className="rounded bg-[#0b62d6]/10 px-0.5 dark:bg-white/15">{sample}</span>
    );
  });
}

/** Steps that do their work out of sight: the customer's chat shows nothing for them. */
const SILENT_NOTES = new Set<PreviewMessage['note']>([
  'condition', 'set_tag', 'set_attribute', 'api_request', 'api_port',
  'actions', 'randomizer', 'google_sheets', 'conversion_event',
]);
/** A wait reads as the business typing. */
const TYPING_NOTES = new Set<PreviewMessage['note']>(['delay', 'smart_delay']);
const isTyping = (m?: PreviewMessage) => !!m && m.from === 'system' && TYPING_NOTES.has(m.note);
/** The business's side of the chat: its messages and its typing. */
const businessSide = (m?: PreviewMessage) => !!m && (m.from === 'bot' || isTyping(m));

/** The fixed clock every message in the phone shows (the status bar's 9:41). */
const PHONE_TIME = '9:41';

/**
 * A thread as a real chat lays it out: silent steps hidden, waits as typing,
 * one Instagram avatar per run of business messages, WhatsApp's tail on the
 * first of a run, quick replies under the newest question only, and "Seen"
 * (Instagram) under the customer's last message. `activeId`: the message the
 * customer is answering (the interactive Preview); without it the newest
 * business message shows its quick replies, idle.
 */
export function PhoneThread({ messages, channel, t, activeId, openList, onToggleList, onPickButton, onPickRow }: {
  messages: PreviewMessage[];
  channel: PhoneChannel;
  t: T;
  activeId?: number;
  openList?: number | null;
  onToggleList?: (id: number) => void;
  onPickButton?: (index: number) => void;
  onPickRow?: (id: string) => void;
}) {
  const shown = messages.filter((m) => !(m.from === 'system' && SILENT_NOTES.has(m.note)));
  const lastBot = [...shown].reverse().find((m) => m.from === 'bot')?.id;
  const last = shown[shown.length - 1];
  const seenId = last?.from === 'customer' ? last.id : undefined;
  return (
    <>
      {shown.map((m, i) => {
        const prev = shown[i - 1];
        const next = shown[i + 1];
        const sameAsPrev = m.from === 'customer' ? prev?.from === 'customer' : businessSide(m) && businessSide(prev);
        const lastOfRun = m.from === 'customer' ? next?.from !== 'customer' : !businessSide(next);
        if (isTyping(m)) return <TypingBubble key={m.id} channel={channel} avatar={lastOfRun} first={!sameAsPrev} />;
        return (
          <PhoneBubble key={m.id} message={m} channel={channel} t={t}
            active={m.id === activeId}
            first={!sameAsPrev}
            avatar={lastOfRun}
            quickReplies={activeId === undefined ? m.id === lastBot : m.id === activeId}
            seen={m.id === seenId}
            listOpen={openList === m.id}
            onToggleList={() => onToggleList?.(m.id)}
            onPickButton={onPickButton}
            onPickRow={onPickRow} />
        );
      })}
    </>
  );
}

/** WhatsApp's little tail on the first bubble of a run. */
function Tail({ side, color }: { side: 'left' | 'right'; color: string }) {
  return (
    <span aria-hidden className={cn('absolute top-0 size-0 border-t-[10px]', side === 'left' ? '-left-2 border-l-[10px] border-l-transparent' : '-right-2 border-r-[10px] border-r-transparent', color)} />
  );
}

/** The business typing (a wait in the flow). */
function TypingBubble({ channel, avatar, first }: { channel: PhoneChannel; avatar: boolean; first: boolean }) {
  const wa = channel === 'whatsapp';
  const skin = PHONE_SKIN[channel];
  return (
    <div className="mr-auto flex shrink-0 items-end gap-2" data-typing="">
      {!wa && (avatar ? <PhoneAvatar channel={channel} /> : <span aria-hidden className="size-7 shrink-0" />)}
      <div className={cn('relative flex items-center gap-1 px-4 py-3', skin.incoming, wa ? 'rounded-lg' : 'rounded-3xl', wa && first && 'rounded-tl-none')}>
        {wa && first && <Tail side="left" color={skin.incomingTail} />}
        {[0, 1, 2].map((i) => (
          <span key={i} className={cn('size-2 animate-pulse rounded-full motion-reduce:animate-none', skin.dot)} style={{ animationDelay: `${i * 180}ms` }} />
        ))}
      </div>
    </div>
  );
}

/**
 * One message inside the phone, drawn as the customer's phone shows it.
 * WhatsApp: the business's dark bubbles with the time inside and the reply
 * buttons as their own rows under the bubble; the customer's green ones with
 * the time and read ticks. Instagram: grey bubbles beside the business's
 * avatar, link buttons as rows inside one grey card, quick replies as pills
 * under the newest question; the customer's purple ones with "Seen".
 * Messenger: the same in its colours, but the buttons step has real buttons (rows in the card), and a list is quick replies.
 * `first`: first of a run (WhatsApp's tail); `avatar`: last of a run
 * (Instagram's avatar); `quickReplies`: show this message's quick replies.
 */
export function PhoneBubble({ message: m, channel, active, listOpen = false, onToggleList, onPickButton, onPickRow, first = true, avatar = true, quickReplies = true, seen = false, t }: {
  message: PreviewMessage;
  channel: PhoneChannel;
  active: boolean;
  listOpen?: boolean;
  onToggleList?: () => void;
  onPickButton?: (index: number) => void;
  onPickRow?: (id: string) => void;
  first?: boolean;
  avatar?: boolean;
  quickReplies?: boolean;
  seen?: boolean;
  t: T;
}) {
  const tPhone = useTranslations('PhoneFrame');
  const dark = channel === 'whatsapp';
  const skin = PHONE_SKIN[channel];
  if (m.from === 'system') {
    return <p className={cn('mx-auto max-w-[90%] text-center text-[11px]', skin.muted)}>{noteText(m, t)}</p>;
  }
  if (m.from === 'customer') {
    const content = m.shared ? (
      <span className="flex items-center gap-1.5 italic">
        {m.shared === 'location' ? <MapPin className="h-4 w-4 shrink-0" /> : m.shared === 'form' ? <ClipboardList className="h-4 w-4 shrink-0" /> : <ImageIcon className="h-4 w-4 shrink-0" />}
        {t(m.shared === 'location' ? 'shared.location' : m.shared === 'form' ? 'shared.form' : 'shared.media')}
      </span>
    ) : m.text;
    if (dark) {
      return (
        <div className={cn('relative ml-auto max-w-[80%] shrink-0 whitespace-pre-wrap break-words rounded-lg px-3.5 py-2 text-[15px]', skin.outgoing, first && 'rounded-tr-none')}>
          {first && <Tail side="right" color={skin.outgoingTail} />}
          {content}
          <span className={cn('float-right mt-1.5 ml-2 inline-flex translate-y-1 items-center gap-0.5 text-[11px]', skin.muted)}>
            {PHONE_TIME}<CheckCheck aria-hidden className="size-4 text-[#34b7f1] dark:text-[#53bdeb]" />
          </span>
        </div>
      );
    }
    return (
      <div className="ml-auto flex max-w-[80%] shrink-0 flex-col items-end gap-0.5">
        <div className={cn('whitespace-pre-wrap break-words rounded-3xl px-3.5 py-2 text-[15px]', skin.outgoing)}>{content}</div>
        {seen && <span className={cn('pr-1 text-[11px]', skin.muted)}>{tPhone('seen')}</span>}
      </div>
    );
  }
  const MediaIcon = m.media?.type === 'video' ? Video : m.media?.type === 'document' ? FileText : m.media?.type === 'audio' ? Music : ImageIcon;
  const empty = !m.text && !m.media && !m.template && !m.cards && !m.place;
  const muted = skin.muted;
  // WhatsApp: each reply button its own row under the bubble. Instagram: rows inside the grey card.
  const row = (enabled: boolean) => cn('flex w-full items-center justify-center gap-1.5 px-3 py-2 text-center text-sm font-medium transition-colors',
    dark ? cn('rounded-lg', skin.incoming) : cn('border-t', skin.line), skin.action,
    enabled ? skin.hover : 'cursor-default');
  const onMessenger = channel === 'messenger';
  const replies = m.buttons ?? [];
  const buttonRows = dark || onMessenger ? replies : [];
  // On Instagram the flow's reply buttons go out as quick replies: pills under the newest question. On Messenger a list does.
  const list = onMessenger ? undefined : m.list;
  const pills = onMessenger ? (m.list?.rows ?? []).map((r) => ({ label: r.title, pick: () => onPickRow?.(r.id) }))
    : dark ? [] : replies.map((label, i) => ({ label, pick: () => onPickButton?.(i) }));
  const rows = (
    <>
      {buttonRows.map((label, i) => (
        <button key={`${i}-${label}`} type="button" disabled={!active} onClick={() => onPickButton?.(i)} className={row(active)}>{label}</button>
      ))}
      {m.links?.map((label, i) => (
        <span key={`link-${i}`} className={row(false)}><ExternalLink className="h-3.5 w-3.5" />{label}</span>
      ))}
      {list && (
        <button type="button" disabled={!active} onClick={onToggleList} aria-expanded={listOpen} className={row(active)}>
          <List className="h-3.5 w-3.5" />{list.button || t('listFallback')}
        </button>
      )}
    </>
  );
  const hasRows = !!(buttonRows.length || m.links?.length || list);
  const several = (m.cards?.length ?? 0) > 1;
  return (
    <div className={cn('mr-auto flex shrink-0 flex-col gap-1.5', several ? 'max-w-full' : 'max-w-[92%]')}>
      <div className="flex min-w-0 items-end gap-2">
        {!dark && (avatar ? <PhoneAvatar channel={channel} /> : <span aria-hidden className="size-7 shrink-0" />)}
        <div className="flex min-w-0 flex-col gap-0.5">
          {m.cards ? (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {m.cards.map((card, i) => (
                <div key={i} className="w-48 shrink-0 overflow-hidden rounded-2xl border border-black/10 bg-white text-black dark:border-white/10 dark:bg-[#262626] dark:text-white">
                  {/* The picture's place, only when the card has one. */}
                  {card.hasImage && <div className="flex h-24 items-center justify-center bg-[#efefef] text-black/40 dark:bg-[#363636] dark:text-white/40"><ImageIcon className="h-6 w-6" /></div>}
                  <div className="px-3 py-2">
                    <p className="break-words text-sm font-semibold">{card.title || <span className="italic opacity-50">{t('emptyMessage')}</span>}</p>
                    {card.subtitle && <p className={cn('break-words text-xs', skin.muted)}>{card.subtitle}</p>}
                  </div>
                  {card.buttons.map((btn, j) => (btn.replyId ? (
                    <button key={j} type="button" disabled={!active} onClick={() => onPickRow?.(btn.replyId!)}
                      className={cn('block w-full border-t px-3 py-1.5 text-center text-sm font-medium', skin.line, skin.action, active ? skin.hover : 'cursor-default')}>
                      {btn.label}
                    </button>
                  ) : (
                    <span key={j} className={cn('flex w-full items-center justify-center gap-1.5 border-t px-3 py-1.5 text-center text-sm font-medium', skin.line, skin.action)}><ExternalLink className="h-3.5 w-3.5" />{btn.label}</span>
                  )))}
                </div>
              ))}
            </div>
          ) : (
            <div className={cn('relative text-[15px] leading-snug',
              skin.incoming, dark ? cn('rounded-lg p-3.5', first && 'rounded-tl-none') : 'overflow-hidden rounded-3xl')}>
              {dark && first && <Tail side="left" color={skin.incomingTail} />}
              <div className={dark ? undefined : 'px-4 py-2.5'}>
                {m.media && (
                  <div className={cn('mb-2 flex items-center gap-2 rounded-lg px-3 py-4 text-xs', skin.inset)}>
                    <MediaIcon className="h-5 w-5 shrink-0" />
                    <span className="truncate">{m.media.filename || t(`media.${m.media.type === 'video' || m.media.type === 'document' || m.media.type === 'audio' ? m.media.type : 'image'}`)}</span>
                  </div>
                )}
                {m.place && <PlaceMap className={skin.inset} />}
                {m.sms && <p className={cn('mb-1 text-[11px] font-medium', muted)}>{t('sms')}</p>}
                {m.template !== undefined && <p className={cn('text-xs italic', muted)}>{m.template ? t('template', { name: m.template }) : t('templateUnset')}</p>}
                {m.header && <p className="mb-1 whitespace-pre-wrap break-words font-semibold">{withSamples(m.header)}</p>}
                {m.publicReply && <p className={cn('mb-1 flex items-center gap-1 text-[11px] font-medium', muted)}><MessageCircle className="h-3 w-3" />{t('publicReply')}</p>}
                {m.text && <p className="whitespace-pre-wrap break-words">{withSamples(m.text)}</p>}
                {empty && <p className={cn('italic', muted)}>{t('emptyMessage')}</p>}
                {m.footer && <p className={cn('mt-1 whitespace-pre-wrap break-words text-xs', muted)}>{withSamples(m.footer)}</p>}
                {dark && <span className={cn('float-right mt-1 ml-2 translate-y-1 text-[11px]', skin.muted)}>{PHONE_TIME}</span>}
              </div>
              {/* Instagram: link buttons and the list button as rows inside the same grey card. */}
              {!dark && hasRows && <div className="flex flex-col">{rows}</div>}
            </div>
          )}
          {dark && hasRows && <div className="flex flex-col gap-0.5">{rows}</div>}
        </div>
      </div>
      {pills.length > 0 && quickReplies && (
        <div className="-mr-3 flex gap-1.5 self-stretch overflow-x-auto pr-3 pl-9 [justify-content:safe_flex-end]" role="group" aria-label={t('quickReplies')}>
          {pills.map(({ label, pick }, i) => (
            <button key={`${i}-${label}`} type="button" disabled={!active} onClick={pick}
              className={cn('shrink-0 rounded-full border border-[#3797f0]/40 bg-white px-3.5 py-1.5 dark:bg-black text-sm font-medium text-[#3797f0] transition-colors', active ? 'hover:bg-[#3797f0]/5' : 'cursor-default')}>
              {label}
            </button>
          ))}
        </div>
      )}
      {list && listOpen && active && (
        <div className={cn('overflow-hidden rounded-xl', dark ? skin.incoming : cn('ml-9 border bg-white dark:bg-[#262626]', skin.line))} role="listbox" aria-label={list.button || t('listFallback')}>
          {list.rows.map((r) => (
            <button key={r.id} type="button" role="option" aria-selected={false} onClick={() => onPickRow?.(r.id)}
              className={cn('block w-full border-b px-3 py-2 text-left last:border-b-0', skin.line, skin.hover)}>
              <span className="block text-sm">{r.title}</span>
              {r.description && <span className={cn('block text-xs', muted)}>{r.description}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export type PreviewT = ReturnType<typeof useTranslations>;
type T = PreviewT;

export function branchLabel(id: string, label: string, t: T) {
  if (id === 'true') return t('branchTrue');
  if (id === 'false') return t('branchFalse');
  if (id === 'fallback') return t('branchFallback');
  return label || id;
}

/** One trace message; reused by the dry-run panel. `instagram` draws Direct-style rounded bubbles. */
export function Bubble({ message: m, active, listOpen, onToggleList, onPickButton, onPickRow, instagram = false, t }: {
  message: PreviewMessage;
  active: boolean;
  listOpen: boolean;
  onToggleList: () => void;
  onPickButton: (index: number) => void;
  onPickRow: (id: string) => void;
  instagram?: boolean;
  t: T;
}) {
  if (m.from === 'system') {
    return (
      <p className="bg-card/70 text-muted-foreground mx-auto max-w-[90%] rounded-md px-2.5 py-1 text-center text-[11px]">
        {noteText(m, t)}
      </p>
    );
  }
  if (m.from === 'customer') {
    return (
      <div className={cn('ml-auto max-w-[80%] whitespace-pre-wrap break-words px-3 py-2 text-sm shadow-sm',
        instagram ? 'rounded-2xl bg-gradient-to-br from-violet-600 to-fuchsia-500 text-white' : 'bg-primary-soft-2 text-foreground rounded-lg rounded-tr-none')}>
        {m.shared ? (
          <span className="flex items-center gap-1.5 italic">
            {m.shared === 'location' ? <MapPin className="h-4 w-4 shrink-0" /> : m.shared === 'form' ? <ClipboardList className="h-4 w-4 shrink-0" /> : <ImageIcon className="h-4 w-4 shrink-0" />}
            {t(m.shared === 'location' ? 'shared.location' : m.shared === 'form' ? 'shared.form' : 'shared.media')}
          </span>
        ) : m.text}
      </div>
    );
  }
  const MediaIcon = m.media?.type === 'video' ? Video : m.media?.type === 'document' ? FileText : m.media?.type === 'audio' ? Music : ImageIcon;
  if (m.cards) return <CardsBubble message={m} active={active} onPickRow={onPickRow} t={t} />;
  const empty = !m.text && !m.media && !m.template && !m.place;
  return (
    <div className="mr-auto flex max-w-[85%] flex-col gap-1">
      <div className={cn('text-foreground px-3 py-2 text-sm', instagram ? 'bg-muted rounded-2xl' : 'border-border bg-card rounded-lg rounded-tl-none border shadow-sm')}>
        {m.media && (
          <div className="bg-muted text-muted-foreground mb-2 flex items-center gap-2 rounded-md px-3 py-4 text-xs">
            <MediaIcon className="h-5 w-5 shrink-0" />
            <span className="truncate">{m.media.filename || t(`media.${m.media.type === 'video' || m.media.type === 'document' || m.media.type === 'audio' ? m.media.type : 'image'}`)}</span>
          </div>
        )}
        {m.place && <PlaceMap className="bg-muted text-muted-foreground" />}
        {m.sms && <p className="text-muted-foreground mb-1 text-xs font-medium">{t('sms')}</p>}
        {m.template !== undefined && <p className="text-muted-foreground text-xs italic">{m.template ? t('template', { name: m.template }) : t('templateUnset')}</p>}
        {m.header && <p className="mb-1 whitespace-pre-wrap break-words font-semibold">{m.header}</p>}
        {m.publicReply && <PublicReplyLabel />}
        {m.text && <p className="whitespace-pre-wrap break-words">{m.text}</p>}
        {empty && <p className="text-muted-foreground italic">{t('emptyMessage')}</p>}
        {m.footer && <p className="text-muted-foreground mt-1 whitespace-pre-wrap break-words text-xs">{m.footer}</p>}
        {m.list && (
          <button
            type="button"
            disabled={!active}
            onClick={onToggleList}
            aria-expanded={listOpen}
            className="border-border text-primary mt-2 flex w-full items-center justify-center gap-1.5 border-t pt-2 text-sm font-medium disabled:opacity-60"
          >
            <List className="h-3.5 w-3.5" />{m.list.button || t('listFallback')}
          </button>
        )}
      </div>
      {m.list && listOpen && active && (
        <div className="border-border bg-card overflow-hidden rounded-lg border shadow-sm" role="listbox" aria-label={m.list.button || t('listFallback')}>
          {m.list.rows.map((row) => (
            <button key={row.id} type="button" role="option" aria-selected={false} onClick={() => onPickRow(row.id)} className="hover:bg-muted border-border block w-full border-b px-3 py-2 text-left last:border-b-0">
              <span className="block text-sm">{row.title}</span>
              {row.description && <span className="text-muted-foreground block text-xs">{row.description}</span>}
            </button>
          ))}
        </div>
      )}
      {m.buttons?.map((label, i) => (
        <button
          key={`${i}-${label}`}
          type="button"
          disabled={!active}
          onClick={() => onPickButton(i)}
          className={cn(
            'border-border bg-card text-primary rounded-lg border px-3 py-1.5 text-center text-sm font-medium shadow-sm transition-colors',
            active ? 'hover:bg-primary-soft' : 'opacity-60'
          )}
        >
          {label}
        </button>
      ))}
      {m.links?.map((label, i) => <LinkChip key={`link-${i}`} label={label} />)}
    </div>
  );
}

/** The map WhatsApp draws above a place's name and address (send_location); a plain area here, nothing is fetched. */
function PlaceMap({ className }: { className?: string }) {
  const tNodes = useTranslations('Flows.builder.nodes');
  return (
    <div role="img" aria-label={tNodes('send_location.label')} className={cn('mb-2 flex h-24 min-w-44 items-center justify-center rounded-lg', className)}>
      <MapPin aria-hidden className="size-7 text-red-500" />
    </div>
  );
}

/** Marks a bot bubble as the public reply under the customer's comment. */
function PublicReplyLabel() {
  const tNodes = useTranslations('Flows.builder.nodes');
  return (
    <p className="text-muted-foreground mb-1 flex items-center gap-1 text-[11px] font-medium">
      <MessageCircle className="h-3 w-3" />{tNodes('ig_comment_reply.label')}
    </p>
  );
}

/** A link button: shown as Instagram draws it, never tappable here (a link tap does not continue the flow). */
function LinkChip({ label }: { label: string }) {
  return (
    <span className="border-border bg-card text-primary flex items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium opacity-80 shadow-sm">
      <ExternalLink className="h-3.5 w-3.5" />{label}
    </span>
  );
}

/** Instagram cards (a gallery scrolls sideways); postback buttons answer the wait like reply buttons. */
function CardsBubble({ message: m, active, onPickRow, t }: { message: PreviewMessage; active: boolean; onPickRow: (id: string) => void; t: T }) {
  return (
    <div className="mr-auto flex max-w-[90%] gap-2 overflow-x-auto pb-1">
      {(m.cards ?? []).map((card, i) => (
        <div key={i} className="border-border bg-card w-52 shrink-0 overflow-hidden rounded-2xl border shadow-sm">
          {card.hasImage && <div className="bg-muted text-muted-foreground flex h-24 items-center justify-center"><ImageIcon className="h-6 w-6" /></div>}
          <div className="px-3 py-2">
            <p className="text-sm font-semibold break-words">{card.title || <span className="text-muted-foreground italic">{t('emptyMessage')}</span>}</p>
            {card.subtitle && <p className="text-muted-foreground text-xs break-words">{card.subtitle}</p>}
          </div>
          {card.buttons.map((b, j) => (b.replyId ? (
            <button key={j} type="button" disabled={!active} onClick={() => onPickRow(b.replyId!)}
              className={cn('border-border text-primary block w-full border-t px-3 py-1.5 text-center text-sm font-medium', active ? 'hover:bg-primary-soft' : 'opacity-60')}>
              {b.label}
            </button>
          ) : (
            <span key={j} className="border-border text-primary flex w-full items-center justify-center gap-1.5 border-t px-3 py-1.5 text-sm font-medium opacity-80">
              <ExternalLink className="h-3.5 w-3.5" />{b.label}
            </span>
          )))}
        </div>
      ))}
    </div>
  );
}

export function noteText(m: PreviewMessage, t: T): string {
  switch (m.note) {
    case 'delay':
      return t('notes.delay', { seconds: Number(m.detail ?? 0) });
    case 'loop':
      return t('notes.loop', { limit: PREVIEW_STEP_LIMIT });
    case 'missing_node':
      return t('notes.missing_node', { key: m.detail ?? '' });
    case 'invalid_answer': {
      const [attempt, max] = (m.detail ?? '').split('/').map(Number);
      return t('notes.invalid_answer', { attempt: attempt || 0, max: max || 0 });
    }
    case 'timeout':
      return t('notes.timeout', { minutes: Number(m.detail) || 0 });
    case 'condition_result':
      return t(m.detail === 'true' ? 'notes.condition_true' : 'notes.condition_false');
    case 'api_port':
      return t('notes.api_port', { port: m.detail ?? '' });
    case undefined:
      return '';
    default:
      return t(`notes.${m.note}`);
  }
}
