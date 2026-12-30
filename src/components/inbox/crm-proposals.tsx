'use client';

// The CRM values the AI proposes in a chat (v3.4-e): the waiting ones above the messages in one line, and each of them with Accept, Dismiss,
// its result and "Put back the old value" in the CRM part of the contact panel. The browser names a proposal and an action, nothing else.
// Accepted is not written yet: the list is loaded again until nothing is being sent. 404 (the switch is off, or not this member's chat): nothing.
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Check, CircleAlert, Loader2, Sparkles, TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import type { CrmProposalAction, CrmProposalDto } from '@/lib/ai/crm-proposal-decisions';
import { authFetch } from '@/lib/auth/client';
import { useFormatter } from '@/lib/format/use-formatter';
import { CRM_LOG_CODES, CRM_PROVIDER_NAMES, type CrmLogCode, type CrmProvider } from '@/lib/integrations/crm/providers';
import { cn } from '@/lib/utils';
import { POLL_DELAYS_MS } from './crm-panel-client';

const PROBLEMS = ['decided', 'open', 'not_undoable', 'not_listed', 'reconnect_needed'] as const;
export type ProposalProblem = (typeof PROBLEMS)[number] | 'failed';
/** Between two looks once POLL_DELAYS_MS is used up: the worker tries a busy CRM again for minutes. Ends by itself: after an hour the job counts as lost. */
const SLOW_LOOK_MS = 60_000;
/** Finished ones shown before "Show all". */
const FINISHED_SHOWN = 3;

export async function loadCrmProposals(conversationId: string, send: typeof authFetch = authFetch): Promise<CrmProposalDto[] | 'none' | null> {
  try {
    const res = await send(`/api/ai/crm-proposals?conversation=${encodeURIComponent(conversationId)}`, { cache: 'no-store' });
    if (res.status === 404 || res.status === 403) return 'none';
    return res.ok ? ((await res.json()) as { proposals: CrmProposalDto[] }).proposals : null;
  } catch {
    return null;
  }
}

/** Null when it was taken, else what went wrong. */
export async function sendCrmProposal(id: string, action: CrmProposalAction, send: typeof authFetch = authFetch): Promise<ProposalProblem | null> {
  try {
    const res = await send(`/api/ai/crm-proposals/${encodeURIComponent(id)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    });
    if (res.ok) return null;
    const { code } = (await res.json().catch(() => ({}))) as { code?: string };
    return PROBLEMS.find((known) => known === code) ?? 'failed';
  } catch {
    return 'failed';
  }
}

/** Being written now. One that is still queued after an hour lost its job (can_decide): waiting for it is no use. */
const sending = (item: CrmProposalDto) => item.status === 'queued' && !item.can_decide;
const isOpen = (item: CrmProposalDto) => item.status === 'waiting' || item.status === 'queued' || item.status === 'unknown';

export interface CrmProposals {
  /** The chat they belong to. */
  chat: string | null;
  items: CrmProposalDto[];
  busy: boolean;
  /** Takes an action; what went wrong, or null. Undefined: another one is on its way, nothing was sent. */
  act: (id: string, action: CrmProposalAction) => Promise<ProposalProblem | null | undefined>;
  reload: () => void;
  /** "Review" was pressed: the panel scrolls to the suggestions once and says so with `shown`. */
  wanted: boolean;
  show: () => void;
  shown: () => void;
}

/** The proposals of the open chat. `newest`: the customer's newest message; the list is loaded again when it changes. */
export function useCrmProposals(conversationId: string | null, enabled: boolean, newest: string | undefined): CrmProposals {
  const [state, setState] = useState<{ chat: string; items: CrmProposalDto[]; step: number; again: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [wantedFor, setWantedFor] = useState<string | null>(null);
  const request = useRef(0);
  const working = useRef(false);
  const chat = enabled ? conversationId : null;
  /** The chat that is open now: an action that ends after a switch must not load the chat it came from. */
  const open = useRef(chat);

  /** `step`: how many looks in a row found one still being sent. */
  const load = useCallback(async (step = 0): Promise<CrmProposalDto[] | null> => {
    if (!chat || chat !== open.current) return null;
    const mine = ++request.current;
    const next = await loadCrmProposals(chat);
    if (mine !== request.current) return null;
    setState((prev) => ({
      chat, step, items: next === 'none' ? [] : next ?? (prev?.chat === chat ? prev.items : []), again: next !== 'none' && (!next || next.some(sending)),
    }));
    return next === 'none' ? null : next;
  }, [chat]);
  useEffect(() => {
    open.current = chat;
    void load();
    return () => {
      // Counts the reads, not a DOM element.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      request.current++;
    };
  }, [chat, load, newest]);
  // Again later while one is being sent, or after a read that failed.
  useEffect(() => {
    if (!state?.again || state.chat !== chat) return;
    const delay = POLL_DELAYS_MS[state.step] ?? (state.items.some(sending) ? SLOW_LOOK_MS : null);
    if (delay === null) return;
    const timer = setTimeout(() => void load(state.step + 1), delay);
    return () => clearTimeout(timer);
  }, [state, chat, load]);

  const act = useCallback(async (id: string, action: CrmProposalAction) => {
    if (working.current) return undefined;
    working.current = true;
    setBusy(true);
    const problem = await sendCrmProposal(id, action);
    // Before the list is read, so an answer that is lost does not leave the buttons of a decided one.
    if (!problem && action !== 'undo') {
      setState((prev) => prev && { ...prev, items: action === 'dismiss' ? prev.items.filter((item) => item.id !== id)
        : prev.items.map((item) => (item.id === id ? { ...item, status: 'queued' as const, code: null, can_decide: false } : item)) });
    }
    const now = (await load())?.find((item) => item.id === id);
    working.current = false;
    setBusy(false);
    // The answer got lost on its way, but the list says that it was taken.
    if (problem === 'failed' && now && (action === 'accept' ? now.status !== 'waiting' && !now.can_decide : action === 'undo' && now.undo === null)) return null;
    return problem;
  }, [load]);

  return {
    chat, items: state && state.chat === chat ? state.items : [], busy, act, reload: useCallback(() => void load(), [load]),
    wanted: wantedFor !== null && wantedFor === chat, show: useCallback(() => setWantedFor(chat), [chat]), shown: useCallback(() => setWantedFor(null), []),
  };
}

/** One line above the messages while something waits for a decision: the panel is closed on a phone. */
export function CrmProposalBanner({ items, onReview }: { items: CrmProposalDto[]; onReview: () => void }) {
  const t = useTranslations('Crm.proposals');
  const count = items.filter((item) => item.status === 'waiting' && item.can_decide).length;
  if (!count) return null;
  return (
    <div role="status" data-crm-proposal-banner className="border-border bg-muted/50 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b px-3 py-2 text-[13px] @md:px-4">
      <Sparkles className="text-primary size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 basis-40 font-semibold">{t('banner', { count })}</span>
      <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2.5 text-xs pointer-coarse:min-h-11" onClick={onReview}>{t('review')}</Button>
    </div>
  );
}

/** Why a value was not written, in words. */
export function useCrmCodeText(provider: CrmProvider): (code: string) => string {
  const t = useTranslations('Crm');
  return (code) => code === 'not_listed' || code === 'not_proven' || code === 'record_missing'
    ? t(`proposals.codes.${code}`, { provider: CRM_PROVIDER_NAMES[provider] })
    : t(`codes.${(CRM_LOG_CODES as readonly string[]).includes(code) ? (code as CrmLogCode) : 'other'}`);
}

const NOTE = 'text-muted-foreground text-[12px] leading-4';

/** One proposal in each of its states. */
export function CrmProposalItem({ item, busy, isAdmin, recordUrl, onAct }: {
  item: CrmProposalDto; busy: boolean;
  /** May open Needs review. */
  isAdmin: boolean;
  /** The record's page at the CRM, already checked. */
  recordUrl: string | null;
  onAct: (action: CrmProposalAction) => void;
}) {
  const t = useTranslations('Crm.proposals');
  const tCrm = useTranslations('Crm.panel');
  const tCall = useTranslations('Contacts.aiSuggestions');
  const codeText = useCrmCodeText(item.provider);
  const format = useFormatter();
  const provider = CRM_PROVIDER_NAMES[item.provider];
  const lost = item.status === 'queued' && item.can_decide;
  const unproven = item.status === 'waiting' && !item.record_proven;
  const warning = `crm-proposal-${item.id}-warning`;
  // A day has no time zone.
  const text = (value: string) => (item.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? format.dateTime(new Date(`${value}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' }) : value);
  const button = 'pointer-coarse:min-h-11 aria-disabled:opacity-50';
  return (
    <>
      <p className="text-[13px] font-medium [overflow-wrap:anywhere]"><Bdi>{item.field}</Bdi></p>
      {item.is_undo && <p className={NOTE}>{t('undoNote')}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px] leading-5 [&_dd]:[overflow-wrap:anywhere] [&_dt]:text-muted-foreground">
        <dt>{item.status === 'applied' ? t('before') : tCall('now')}</dt>
        {item.current === null ? <dd className="text-muted-foreground">{tCall('empty')}</dd> : <dd><Bdi>{text(item.current)}</Bdi></dd>}
        <dt>{t('new')}</dt>
        {item.value === null ? <dd className="text-muted-foreground">{t('gone')}</dd> : <dd className="font-medium"><Bdi>{text(item.value)}</Bdi></dd>}
      </dl>
      {item.reason && (
        <div className="text-[12px] leading-4">
          <p className="text-muted-foreground">{t('wrote')}</p>
          <p className="mt-0.5 border-s-2 border-separator ps-2 [overflow-wrap:anywhere]"><Bdi>{item.reason}</Bdi></p>
        </div>
      )}
      {unproven && (
        <p id={warning} className="flex gap-1.5 text-[12px] leading-4 font-medium text-amber-700 dark:text-amber-400">
          <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden /> <span>{t('unproven')}</span>
        </p>
      )}
      {/* Why it came back after somebody accepted it; the warning above already says "not proven". */}
      {item.status === 'waiting' && item.code && !(unproven && item.code === 'not_proven') && (
        <p className={NOTE}>{item.code === 'not_proven' ? codeText(item.code) : t('notUpdatedWhy', { reason: codeText(item.code) })}</p>
      )}
      {item.status === 'queued' && (
        <p className={cn(NOTE, 'flex items-center gap-1.5')}>
          {!lost && <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}{lost ? tCrm('slow') : t('sending', { provider })}
        </p>
      )}
      {item.status === 'applied' && (
        <p className={cn(NOTE, 'flex gap-1.5')}>
          <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
          <span>{t('updated', { provider })}{item.applied_at && <> · <Bdi>{format.dateTime(new Date(item.applied_at), { dateStyle: 'medium' })}</Bdi></>}{item.auto && <><br />{t('auto')}</>}</span>
        </p>
      )}
      {(item.status === 'failed' || item.status === 'changed_meanwhile') && (
        <p className="flex gap-1.5 text-[12px] leading-4">
          <CircleAlert className="text-destructive size-3.5 shrink-0" aria-hidden />
          <span>{item.status === 'changed_meanwhile' ? t('changed', { provider }) : item.code ? t('notUpdatedWhy', { reason: codeText(item.code) }) : t('notUpdated')}</span>
        </p>
      )}
      {item.status === 'unknown' && (
        <p className="flex gap-1.5 text-[12px] leading-4">
          <CircleAlert className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <span>{t('unclear')}{isAdmin && <> <Link href="/settings?tab=needs-review" className="text-primary font-semibold hover:underline">{t('openReview')}</Link></>}</span>
        </p>
      )}
      {item.can_decide && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" className={cn('text-primary hover:text-primary', button)} aria-disabled={busy}
            aria-label={`${lost ? tCrm('tryAgain') : t('accept')}: ${item.field}`} aria-describedby={unproven ? warning : undefined} onClick={() => onAct('accept')}>
            {lost ? tCrm('tryAgain') : t('accept')}
          </Button>
          {!lost && <Button type="button" size="sm" variant="outline" className={button} aria-disabled={busy}
            aria-label={`${tCall('dismiss')}: ${item.field}`} onClick={() => onAct('dismiss')}>{tCall('dismiss')}</Button>}
        </div>
      )}
      {item.undo === 'available' && (
        <Button type="button" size="sm" variant="outline" className={cn('h-auto min-h-7 max-w-full rounded-full py-1 whitespace-normal', button)} aria-disabled={busy}
          aria-label={`${t('undo')}: ${item.field}`} onClick={() => onAct('undo')}>{t('undo')}</Button>
      )}
      {item.undo === 'manual' && (
        <p className={NOTE}>
          {t(item.current === null ? 'clearByHand' : 'changeByHand', { provider })}
          {recordUrl && <> <a href={recordUrl} target="_blank" rel="noopener noreferrer" className="text-primary font-semibold hover:underline">{tCrm('open', { provider })}</a></>}
        </p>
      )}
    </>
  );
}

/** The proposals of one CRM in the contact panel. */
export function CrmProposalList({ provider, proposals, isAdmin, recordUrl }: { provider: CrmProvider; proposals: CrmProposals; isAdmin: boolean; recordUrl: string | null }) {
  const t = useTranslations('Crm.proposals');
  const tErr = useTranslations('Crm.errors');
  const [all, setAll] = useState(false);
  const [note, setNote] = useState<{ text: string; problem: boolean } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const focusAt = useRef<number | null>(null);
  const { items, busy, act, wanted, shown } = proposals;
  const own = items.filter((item) => item.provider === provider);
  const finished = own.filter((item) => !isOpen(item));
  const visible = [...own.filter(isOpen), ...(all ? finished : finished.slice(0, FINISHED_SHOWN))];
  const title = `crm-proposals-${provider}`;

  const waits = own.some((item) => item.can_decide);

  // "Review" above the messages: to the CRM where something waits.
  useEffect(() => {
    if (!wanted || !waits || !root.current) return;
    root.current.scrollIntoView({ block: 'start' });
    root.current.focus({ preventScroll: true });
    shown();
  }, [wanted, waits, shown]);
  // The pressed button is gone: on to the entry in its place, or to the list.
  useEffect(() => {
    const at = focusAt.current;
    if (at === null) return;
    focusAt.current = null;
    const rows = root.current?.querySelectorAll<HTMLElement>('[data-crm-proposal]');
    (rows?.[Math.min(at, rows.length - 1)] ?? root.current)?.focus();
  }, [note]);

  const decide = async (item: CrmProposalDto, action: CrmProposalAction, at: number) => {
    const problem = await act(item.id, action);
    if (problem === undefined) return;
    // An undo is a new entry at the top.
    if (document.activeElement === document.body || root.current?.contains(document.activeElement)) focusAt.current = action === 'undo' && !problem ? 0 : at;
    setNote({ problem: !!problem, text: !problem ? t(action === 'dismiss' ? 'dismissed' : 'sending', { provider: CRM_PROVIDER_NAMES[provider] })
      : problem === 'failed' ? tErr('generic') : problem === 'reconnect_needed' ? tErr('reconnect_needed') : problem === 'not_listed' ? t('codes.not_listed') : t(`errors.${problem}`) });
  };
  if (!own.length && !note) return null;
  return (
    <div ref={root} tabIndex={-1} role="group" aria-labelledby={own.length ? title : undefined} data-testid="crm-proposals"
      className="scroll-mt-3 rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      {own.length > 0 && <>
        <h4 id={title} className="mb-1.5 flex items-center gap-1.5 text-[13px] font-semibold"><Sparkles className="text-primary size-3.5" aria-hidden />{t('title')}</h4>
        <ul data-panel-card className="bg-card ring-border/80 divide-y divide-separator overflow-hidden rounded-xl ring-1">
          {visible.map((item, at) => (
            <li key={item.id} data-crm-proposal={item.status} tabIndex={-1}
              className="space-y-2 px-3 py-2.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
              <CrmProposalItem item={item} busy={busy} isAdmin={isAdmin} recordUrl={recordUrl} onAct={(action) => void decide(item, action, at)} />
            </li>
          ))}
        </ul>
        {!all && finished.length > FINISHED_SHOWN && (
          <Button type="button" variant="link" size="sm" className="px-0 pointer-coarse:min-h-11" onClick={() => setAll(true)}>{t('showAll', { count: own.length })}</Button>
        )}
      </>}
      {/* Always here, so that a screen reader hears it change. */}
      <p role="status" className={note?.problem ? 'text-destructive mt-1.5 text-[12px] leading-4 font-medium' : 'sr-only'}>{note?.text ?? ''}</p>
    </div>
  );
}
