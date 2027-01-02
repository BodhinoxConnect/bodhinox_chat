'use client';

// The Campaigns tab (ad management, phase A): the connected ad account's
// campaigns, ad sets and ads as a tree, with Meta's delivery status, budget,
// end date and the last 30 days' spend and results (chats or leads, by what the
// campaign is for). Search and a status filter narrow the tree. Admins can pause /
// resume, change a budget or an ad set's end date, and rename, each after a confirm
// step that states the exact change. Changes are sent by the worker; while one
// is on its way the panel refreshes itself. A change whose outcome Meta left
// unclear is listed for an admin to check again or dismiss. A workspace daily
// budget cap stops anyone from setting (or resuming at) a higher budget.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  CalendarDays, ChevronRight, FolderKanban, Loader2, Megaphone, MessageCircle, MousePointerClick,
  Pause, Pencil, Play, RefreshCw, Search, ShieldAlert, ShoppingBag, UserPlus, Wallet, type LucideIcon,
} from 'lucide-react';
import { AdsIcon, AdsList, AdsRow, LoadingRows, RowMoreMenu, StatusChip } from '@/components/ads/ads-ui';
import { EmptyState } from '@/components/ui/empty-state';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fromZonedInput, isoToZonedInput } from '@/lib/time/workspace-time';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { OptionSelect } from '@/components/ui/option-select';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { DatePicker } from '@/components/ui/date-picker';
import { Label } from '@/components/ui/label';
import { formatSpend, statusGroup, type StatusFilter } from '@/components/ads/ads-table';
import { resultKindOf, type ResultKind } from '@/components/ads/ads-shared';
import { authFetch } from '@/lib/auth/client';
import { isCurrencyCode } from '@/lib/commerce/money';
import { formatMoney } from '@/lib/format/money';
import { moneyInputExample, moneyInputText, parseMoneyInput } from '@/lib/format/money-input';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import type { AdChangeDto, AdChangeField, AdManageView, AdObjectDto } from '@/lib/meta-ads/manage';
import { moneyMatchesMeta } from '@/lib/meta-ads/currency';
import { cn } from '@/lib/utils';

type Edit =
  | { kind: 'daily_budget' | 'lifetime_budget'; object: AdObjectDto }
  | { kind: 'end_time'; object: AdObjectDto }
  | { kind: 'name'; object: AdObjectDto }
  /** `limit`: one currency's; without it the workspace's only one. */
  | { kind: 'cap'; limit?: NonNullable<AdManageView['limits']>[number] };

/** A campaign's icon by what it is for; an objective not listed gets the megaphone. */
const OBJECTIVE_ICONS: Record<string, LucideIcon> = {
  OUTCOME_ENGAGEMENT: MessageCircle,
  OUTCOME_LEADS: UserPlus,
  OUTCOME_SALES: ShoppingBag,
  OUTCOME_TRAFFIC: MousePointerClick,
};
/** A recent change's icon by what was changed. */
const CHANGE_ICONS: Record<AdChangeField, LucideIcon> = {
  status: Play,
  daily_budget: Wallet,
  lifetime_budget: Wallet,
  end_time: CalendarDays,
  name: Pencil,
};

/** Refresh while a change is on its way, for at most this long. */
const POLL_MS = 4000;
const POLL_LIMIT = 30;

const money = (minor: number | null, currency: string | null) =>
  minor === null ? '-' : currency && isCurrencyCode(currency) ? formatMoney(minor, currency, { locale: 'en' }) : minor.toLocaleString();

/** A budget change that failed with no code from Meta, in a currency we do not send: the worker stopped it. */
export const currencyRefused = (c: Pick<AdChangeDto, 'status' | 'field' | 'lastErrorCode'>, currency: string | null) =>
  c.status === 'failed' && !c.lastErrorCode && (c.field === 'daily_budget' || c.field === 'lifetime_budget') && !!currency && !moneyMatchesMeta(currency);

/** What a budget field starts with: the region's own decimal mark, without grouping; parseMoneyInput reads it back. */
export const amountDraft = (minor: number | null | undefined, currency: string | null | undefined) =>
  minor != null && currency && isCurrencyCode(currency) ? moneyInputText(minor, currency) : '';

/** What an amount being edited is in: the workspace cap in the primary ad account's currency, a budget in its own ad account's. */
export const editCurrency = (edit: Edit, primary: string | null) => (edit.kind === 'cap' ? (edit.limit ? edit.limit.currency : primary) : edit.object.currency);

/** The daily limit that counts for an amount in this currency: its own one when there are several. */
export const limitFor = (view: Pick<AdManageView, 'limits' | 'maxDailyBudget' | 'primaryCurrency'>, currency: string | null) =>
  view.limits ? view.limits.find((l) => l.currency === currency) ?? { currency, maxDailyBudget: null, needed: false }
    : { currency: view.primaryCurrency, maxDailyBudget: view.maxDailyBudget, needed: false };

/** A change the worker stopped before Meta (no code): above the daily limit, still waiting for the limit of its currency, or something else that changed meanwhile. */
export const stoppedWhy = (c: Pick<AdChangeDto, 'status' | 'field' | 'toValue' | 'fromValue' | 'lastErrorCode' | 'overLimit'>, limit: { needed: boolean }) => {
  if (c.status !== 'failed' || c.lastErrorCode) return null;
  if (c.overLimit) return 'over';
  const more = c.field === 'status' ? c.toValue === 'ACTIVE' : (c.field === 'daily_budget' || c.field === 'lifetime_budget') && Number(c.toValue) > Number(c.fromValue ?? 0);
  return more && limit.needed ? 'limit' : 'other';
};

type CurrencyLimit = NonNullable<AdManageView['limits']>[number];

/** Each currency that still needs its daily limit, with the way to set it. */
export function LimitsNeeded({ limits, canManage, busy, onSet }: {
  limits: CurrencyLimit[] | undefined; canManage: boolean; busy: boolean; onSet: (limit: CurrencyLimit) => void;
}) {
  const t = useTranslations('Ads.manage');
  return limits?.filter((l) => l.needed).map((l) => (
    <div key={l.currency} className="flex flex-wrap items-center justify-between gap-3 rounded-group border border-amber-500/40 bg-amber-500/5 p-4" data-testid="ad-limit-needed">
      <p className="min-w-0 flex-1 basis-60 text-sm text-foreground">{t('limitNeededIn', { currency: l.currency! })}</p>
      {canManage && <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => onSet(l)}>{t('setCapIn', { currency: l.currency! })}</Button>}
    </div>
  ));
}

/** Why a change never reached Meta. */
export function StoppedNote({ change, limit }: { change: Parameters<typeof stoppedWhy>[0]; limit: { needed: boolean } }) {
  const t = useTranslations('Ads.manage');
  const why = stoppedWhy(change, limit);
  return why && <span className="text-destructive">{t(`stopped.${why}`)}</span>;
}

/** The typed amount in minor units; null when it does not read as one, or its currency is not known. */
export function editedAmount(edit: Edit, draft: string, primary: string | null): number | null {
  const currency = editCurrency(edit, primary);
  if (!currency || !isCurrencyCode(currency)) return null;
  try {
    return parseMoneyInput(draft, currency);
  } catch {
    return null;
  }
}

/** A line's budget in its own ad account's currency. */
export const budgetShown = (o: Pick<AdObjectDto, 'dailyBudget' | 'lifetimeBudget' | 'currency'>) =>
  o.dailyBudget !== null ? { label: 'perDay', amount: money(o.dailyBudget, o.currency) } as const
    : o.lifetimeBudget !== null ? { label: 'total', amount: money(o.lifetimeBudget, o.currency) } as const : null;

type CampaignTree = { campaign: AdObjectDto; adsets: { adset: AdObjectDto; ads: AdObjectDto[] }[] }[];

/**
 * The tree for a search and a status. A line that matches keeps everything under it; one that does not
 * stays only to lead to the matches under it, and is in `leading` so it is shown open.
 */
export function narrowTree(tree: CampaignTree, search: string, status: StatusFilter): { tree: CampaignTree; leading: Set<string> } {
  const wanted = search.trim().toLowerCase();
  const leading = new Set<string>();
  const hit = (o: AdObjectDto) => (!wanted || (o.name ?? '').toLowerCase().includes(wanted) || o.id === wanted)
    && (status === 'all' || statusGroup(o.effectiveStatus ?? o.status) === status);
  const narrowed = tree.flatMap((c) => {
    if (hit(c.campaign)) return [c];
    const adsets = c.adsets.flatMap((s) => {
      if (hit(s.adset)) return [s];
      const ads = s.ads.filter(hit);
      if (ads.length) leading.add(s.adset.id);
      return ads.length ? [{ adset: s.adset, ads }] : [];
    });
    if (adsets.length) leading.add(c.campaign.id);
    return adsets.length ? [{ campaign: c.campaign, adsets }] : [];
  });
  return { tree: narrowed, leading };
}

/**
 * What a line shows as its result, by what its campaign is for. Purchases and link clicks are not in this
 * list's data: a dash, never a 0, unless the line did start chats.
 */
export function resultShown(o: Pick<AdObjectDto, 'conversationsStarted' | 'leads'>, kind: ResultKind) {
  if (kind === 'leads') return { label: 'leads30', value: o.leads } as const;
  if (kind === 'conversations' || o.conversationsStarted) return { label: 'chats30', value: o.conversationsStarted } as const;
  return { label: kind === 'purchases' ? 'purchases30' : 'linkClicks30', value: null } as const;
}

/** After Refresh: still waiting for newer data, or none came in the time it is looked for. */
export const refreshState = (awaited: { from: string | null; tries: number } | null, synced: string | null) =>
  !awaited || synced !== awaited.from ? null : awaited.tries < POLL_LIMIT ? 'refreshing' : 'refreshNothing';

export function CampaignsPanel({ canManage, adAccountId = null, focusId = null }: {
  canManage: boolean;
  adAccountId?: string | null;
  /** The campaign, ad set or ad to open at (from an ad's details). */
  focusId?: string | null;
}) {
  const t = useTranslations('Ads.manage');
  const tm = useTranslations('MoneyInput');
  const { formatWith, timeZone } = useWorkspaceTime();
  const when = (iso: string) => formatWith(iso, { dateStyle: 'medium', timeStyle: 'short' });
  const tAds = useTranslations('Ads');
  const tTable = useTranslations('Ads.table');
  const confirm = useConfirm();
  const [view, setView] = useState<AdManageView | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  /** Lines folded or unfolded by hand since the last search: the rest are as the search left them. */
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const [edit, setEdit] = useState<Edit | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const polls = useRef(0);
  // Opened up to the focused line once; after that the member folds and unfolds as they like.
  const focused = useRef(false);
  const showFocused = useCallback((line: HTMLLIElement | null) => line?.scrollIntoView({ block: 'center' }), []);
  // After Refresh: the time of the data then on screen, until newer data is in.
  const [awaited, setAwaited] = useState<{ from: string | null; tries: number } | null>(null);

  /** quiet: a reload in the background, which leaves the list on screen when it fails. */
  const load = useCallback(async (quiet = false) => {
    if (!quiet) setFailed(false);
    try {
      const res = await authFetch(`/api/meta-ads/manage?adAccountId=${encodeURIComponent(adAccountId ?? 'all')}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const next = (await res.json()) as AdManageView;
      const target = focused.current ? undefined : next.objects.find((o) => o.id === focusId);
      if (target) setOpen(new Set([target.campaignId, target.adsetId].filter((id): id is string => !!id && id !== target.id)));
      focused.current = true;
      setView(next);
      return true;
    } catch {
      if (!quiet) setFailed(true);
      return false;
    }
  }, [adAccountId, focusId]);

  useEffect(() => {
    void load();
  }, [load]);

  const queued = view?.changes.some((c) => c.status === 'queued') ?? false;
  useEffect(() => {
    if (!queued) {
      polls.current = 0;
      return;
    }
    if (polls.current >= POLL_LIMIT) return;
    const timer = setTimeout(() => {
      polls.current += 1;
      void load(true);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [queued, view, load]);

  // Meta's answer comes from the worker: look for it until it is here, for at most two minutes.
  const synced = view?.syncedAt ?? null;
  useEffect(() => {
    if (!awaited || synced !== awaited.from || awaited.tries >= POLL_LIMIT) return;
    const timer = setTimeout(() => {
      void load(true).finally(() => setAwaited((a) => a && { ...a, tries: a.tries + 1 }));
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [awaited, synced, load]);

  const primaryCurrency = view?.primaryCurrency ?? null;
  // An amount in a currency that is not known cannot be typed.
  const limits = view?.limits?.filter((l) => l.currency !== null);
  const canChange = canManage && !!view?.manageEnabled && (view?.missingScopes.length ?? 1) === 0;
  const openChange = useMemo(() => {
    const map = new Map<string, AdChangeDto>();
    for (const c of view?.changes ?? []) if (c.status === 'queued' || c.status === 'unknown') map.set(`${c.objectId}:${c.field}`, c);
    return map;
  }, [view]);

  const fullTree = useMemo((): CampaignTree => {
    const objects = view?.objects ?? [];
    const children = (level: AdObjectDto['level'], parent: (o: AdObjectDto) => string | null, id: string) =>
      objects.filter((o) => o.level === level && parent(o) === id);
    return objects.filter((o) => o.level === 'campaign').map((campaign) => ({
      campaign,
      adsets: children('adset', (o) => o.campaignId, campaign.id).map((adset) => ({
        adset,
        ads: children('ad', (o) => o.adsetId, adset.id),
      })),
    }));
  }, [view]);

  const narrowing = search.trim() !== '' || status !== 'all';
  const { tree, leading } = useMemo(() => narrowTree(fullTree, search, status), [fullTree, search, status]);
  const isOpen = (id: string) => (narrowing ? leading.has(id) !== flipped.has(id) : open.has(id));
  const toggle = (id: string) => (narrowing ? setFlipped : setOpen)((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  // Only the statuses these lines have (and the one picked); with a single kind there is nothing to filter.
  const present = new Set((view?.objects ?? []).map((o) => statusGroup(o.effectiveStatus ?? o.status)));
  const statusChoices = (['active', 'paused', 'rejected', 'other'] as const).filter((g) => present.has(g) || g === status);

  // Changes come for every ad account. With one chosen, those of the others are not in its list.
  const here = useMemo(() => new Map(view?.objects.map((o) => [o.id, o.currency])), [view]);
  const isElsewhere = (c: AdChangeDto) => !!adAccountId && !here.has(c.objectId);
  // Unclear ones stay in sight whatever account is chosen: ask which account they are in, and its currency.
  const [accountOf, setAccountOf] = useState<Map<string, LinkedAdAccount>>(new Map());
  const askAccounts = view?.changes.some((c) => c.status === 'unknown' && isElsewhere(c)) ?? false;
  useEffect(() => {
    if (!askAccounts) return;
    let live = true;
    const read = async <T,>(url: string) => {
      const res = await authFetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      return (await res.json()) as T;
    };
    Promise.all([
      read<AdManageView>('/api/meta-ads/manage?adAccountId=all'), read<{ accounts: LinkedAdAccount[] }>('/api/meta-ads/accounts'),
    ]).then(([all, linked]) => {
      const byId = new Map(linked.accounts.map((a) => [a.adAccountId, a]));
      if (live) setAccountOf(new Map(all.objects.flatMap((o) => { const a = byId.get(o.adAccountId ?? ''); return a ? [[o.id, a] as const] : []; })));
    }).catch(() => { /* the line then says "another ad account" */ });
    return () => { live = false; };
  }, [askAccounts]);

  const currencyOf = (c: AdChangeDto) => here.get(c.objectId) ?? accountOf.get(c.objectId)?.currency ?? c.currency ?? null;

  const startEdit = (next: Edit) => {
    setEdit(next);
    if (next.kind === 'daily_budget' || next.kind === 'lifetime_budget') {
      const minor = next.kind === 'daily_budget' ? next.object.dailyBudget : next.object.lifetimeBudget;
      setDraft(amountDraft(minor, next.object.currency));
    } else if (next.kind === 'end_time') setDraft(isoToZonedInput(next.object.endTime, timeZone));
    else if (next.kind === 'name') setDraft(next.object.name ?? '');
    else if (next.kind === 'cap') {
      setDraft(next.limit ? amountDraft(next.limit.maxDailyBudget, next.limit.currency) : amountDraft(view?.maxDailyBudget, primaryCurrency));
    }
  };

  const errorMessage = async (res: Response) => {
    const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
    return typeof body?.message === 'string' ? body.message : t('failed');
  };

  /** The value sent to the API, or null (with a toast) when the input is not usable. */
  const valueOf = (current: Edit): string | number | null => {
    if (current.kind === 'name') return draft.trim() || null;
    if (current.kind === 'end_time') {
      return fromZonedInput(draft, timeZone)?.toISOString() ?? null;
    }
    return editedAmount(current, draft, primaryCurrency);
  };

  const submit = async () => {
    if (!edit) return;
    if (edit.kind === 'cap' && draft.trim() === '') return saveCap(null);
    const value = valueOf(edit);
    if (value === null || value === 0) {
      const isMoney = edit.kind === 'cap' || edit.kind === 'daily_budget' || edit.kind === 'lifetime_budget';
      const currency = editCurrency(edit, primaryCurrency);
      const unread = value === null && isMoney && draft.trim() !== '' && currency && isCurrencyCode(currency);
      toast.error(unread ? tm('retype', { example: moneyInputExample(currency) }) : t('invalidValue'));
      return;
    }
    if (edit.kind === 'cap') return saveCap(value as number);
    await send(edit.object, edit.kind, String(value));
  };

  const changeStatus = async (o: AdObjectDto) => {
    const resume = o.status === 'PAUSED';
    if (await confirm({
      title: t(resume ? 'confirmResume' : 'confirmPause', { name: o.name ?? o.id }),
      body: t(resume ? 'resumeHelp' : 'pauseHelp'),
      confirmLabel: t(resume ? 'resume' : 'pause'),
    })) await send(o, 'status', resume ? 'ACTIVE' : 'PAUSED');
  };

  const send = async (object: AdObjectDto, field: AdChangeField, value: string) => {
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/manage/changes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ objectId: object.id, field, value }),
      });
      if (!res.ok) {
        toast.error(await errorMessage(res));
        return;
      }
      toast.success(t('sent'));
      setEdit(null);
      polls.current = 0;
      await load();
    } finally {
      setBusy(false);
    }
  };

  const saveCap = async (cap: number | null) => {
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/manage/budget-cap', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxDailyBudget: cap, ...(edit?.kind === 'cap' && edit.limit ? { currency: edit.limit.currency } : {}) }),
      });
      if (!res.ok) {
        toast.error(await errorMessage(res));
        return;
      }
      toast.success(t('capSaved'));
      setEdit(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const reconcile = async (change: AdChangeDto, action: 'recheck' | 'dismiss') => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/meta-ads/manage/changes/${change.id}/${action}`, { method: 'POST' });
      if (!res.ok) {
        toast.error(await errorMessage(res));
        return;
      }
      const body = (await res.json()) as { change: AdChangeDto };
      if (action === 'recheck') toast[body.change.status === 'applied' ? 'success' : 'info'](
        body.change.status === 'applied' ? t('recheckApplied') : t('recheckNotShown'));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/manage/sync', { method: 'POST' });
      if (!res.ok) throw new Error();
      toast.success(t('refreshQueued'));
      setAwaited({ from: synced, tries: 0 });
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };

  const fieldLabel = (field: AdChangeField) => t(`fields.${field}`);
  const shown = (change: AdChangeDto, value: string | null) => {
    if (value === null) return '-';
    if (change.field === 'daily_budget' || change.field === 'lifetime_budget') {
      // An amount of an account whose currency is not known is left out, not shown in the wrong one.
      const own = currencyOf(change);
      return own ? money(Number(value), own) : '-';
    }
    if (change.field === 'end_time') return when(value);
    if (change.field === 'status') return t(`status.${value === 'ACTIVE' ? 'active' : 'paused'}`);
    return value;
  };

  /** One figure at the end of a row: the number over its label, one line on a phone. */
  const figure = (label: string, value: string | null, width = 'sm:min-w-24') => (
    <span className={cn('flex flex-wrap items-baseline gap-x-1.5 sm:flex-col sm:items-end sm:gap-x-0', width, value === null && 'max-sm:hidden')}>
      <bdi className="text-[15px] font-semibold text-foreground tabular-nums sm:whitespace-nowrap">{value ?? '-'}</bdi>
      <span className="text-xs">{label}</span>
    </span>
  );

  const row = (o: AdObjectDto, depth: number, expandable: boolean, kind: ResultKind) => {
    const pending = openChange.get(`${o.id}:status`);
    const paused = o.status === 'PAUSED';
    const changeable = o.status === 'ACTIVE' || o.status === 'PAUSED';
    const icon = OBJECTIVE_ICONS[o.objective ?? ''] ?? Megaphone;
    const budget = budgetShown(o);
    // An amount typed without a known currency could be sent 100 times too large.
    const noMoney = !o.currency || !isCurrencyCode(o.currency);
    const result = resultShown(o, kind);
    return (
      <li key={o.id} data-ad-object={o.level} ref={o.id === focusId ? showFocused : undefined}
        className={cn(
          o.id === focusId && 'bg-muted/60',
          'relative flex min-h-14 min-w-0 items-center gap-3 py-2.5 pe-4 transition-colors duration-150 hover:bg-muted/60',
          'not-first:before:absolute not-first:before:end-0 not-first:before:top-0 not-first:before:h-px not-first:before:bg-separator',
          // Each step in is as wide as the arrow; the line above a row starts where its text does.
          depth === 0 ? 'ps-2 not-first:before:start-23' : depth === 1 ? 'ps-10 not-first:before:start-18' : 'ps-18 not-first:before:start-18',
        )}>
        {expandable ? (
          // On touch the target is 44px without moving the text.
          <button type="button" onClick={() => toggle(o.id)} aria-expanded={isOpen(o.id)}
            aria-label={t(isOpen(o.id) ? 'collapse' : 'expand', { name: o.name ?? o.id })}
            className="relative -me-2 grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-2">
            <ChevronRight aria-hidden className={cn('size-4 transition-transform motion-reduce:transition-none', isOpen(o.id) ? 'rotate-90' : 'rtl:-scale-x-100')} />
          </button>
        ) : depth < 2 && <span aria-hidden className="-me-2 size-7 shrink-0" />}
        {depth === 0 && <AdsIcon icon={icon} />}
        {o.level === 'ad' && o.thumbnailUrl && (
          // Meta's signed creative URL (refreshed by each sync).
          // eslint-disable-next-line @next/next/no-img-element
          <img src={o.thumbnailUrl} alt="" className="size-10 shrink-0 rounded-[11px] border border-border object-cover" loading="lazy" referrerPolicy="no-referrer" />
        )}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1.5">
          <div className="min-w-0 flex-1 basis-40 wrap-anywhere">
            <p title={o.id} className="text-[15px] font-semibold text-foreground">{o.name ?? o.id}</p>
            <div className="mt-0.5 text-[13px] text-muted-foreground">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <StatusChip status={o.effectiveStatus ?? o.status} reason={o.reviewFeedback} />
                <span>
                  {t(`levels.${o.level}`)}
                  {o.level === 'adset' && o.destinationType && <> · {t.has(`destinations.${o.destinationType}`) ? t(`destinations.${o.destinationType}`) : o.destinationType}</>}
                </span>
              </div>
              {o.endTime && <p>{t('ends')} {formatWith(o.endTime, { dateStyle: 'medium' })}</p>}
            </div>
            {o.reviewFeedback && (
              <p className="mt-1 max-w-80 text-xs text-destructive" data-testid="ad-review-feedback">{t('reviewReason', { reason: o.reviewFeedback })}</p>
            )}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-muted-foreground sm:justify-end sm:text-end">
            {figure(t('budget'), budget && t(budget.label, { amount: budget.amount }), 'sm:min-w-28')}
            {figure(t('spend30'), o.spend === null ? null : formatSpend(o.spend, o.currency))}
            {figure(t(result.label), result.value === null ? null : result.value.toLocaleString(), 'sm:w-32')}
          </div>
          {canChange && (
            // Always there from sm up, so the figures line up whether or not the row can be paused.
            <div className={cn('flex justify-end sm:ms-auto sm:w-24', !changeable && 'max-sm:hidden')}>
              {changeable && (
                <Button type="button" variant="outline" size="sm" disabled={!!pending || busy}
                  onClick={() => void changeStatus(o)}>
                  {pending ? <Loader2 className="size-3.5 animate-spin" /> : paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                  {paused ? t('resume') : t('pause')}
                </Button>
              )}
            </div>
          )}
        </div>
        {canChange && (
          <RowMoreMenu label={tAds('actionsFor', { name: o.name ?? o.id })} actions={[
            ...(o.dailyBudget !== null ? [{ label: t('changeDaily'), disabled: noMoney, onSelect: () => startEdit({ kind: 'daily_budget', object: o }) }] : []),
            ...(o.lifetimeBudget !== null ? [{ label: t('changeLifetime'), disabled: noMoney, onSelect: () => startEdit({ kind: 'lifetime_budget', object: o }) }] : []),
            ...(o.level === 'adset' ? [{ label: t('changeEnd'), onSelect: () => startEdit({ kind: 'end_time', object: o }) }] : []),
            { label: t('rename'), onSelect: () => startEdit({ kind: 'name', object: o }) },
          ]} />
        )}
      </li>
    );
  };

  if (failed) {
    return (
      <div className="flex items-center gap-2 text-sm text-destructive">
        {tAds('loadFailed')}
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>{tAds('retry')}</Button>
      </div>
    );
  }
  if (!view) return <LoadingRows />;

  const unknown = view.changes.filter((c) => c.status === 'unknown');
  const recent = view.changes.filter((c) => c.status !== 'unknown' && !isElsewhere(c)).slice(0, 8);
  const refreshing = refreshState(awaited, synced);
  const title = edit?.kind === 'cap' ? t('capTitle')
    : edit ? t(`edit.${edit.kind}`, { name: edit.object.name ?? edit.object.id }) : '';

  return (
    <div data-support-area="ads.campaigns.structure" className="space-y-4" data-testid="campaigns-panel">
      {!view.manageEnabled && <p className="rounded-xl bg-muted p-3 text-sm text-muted-foreground">{t('manageOff')}</p>}
      {view.manageEnabled && view.missingScopes.length > 0 && (
        <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-300">
          {t.rich('missingScopes', {
            scopes: view.missingScopes.join(', '),
            link: (chunks) => <Link href="/ads?tab=setup" className="font-medium underline underline-offset-4">{chunks}</Link>,
          })}
        </p>
      )}

      <div className="space-y-2">
        <div className="flex items-start gap-1">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 max-sm:basis-full sm:max-w-64">
              <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input type="search" value={search} maxLength={200} onChange={(e) => { setSearch(e.target.value); setFlipped(new Set()); }}
                aria-label={tTable('search')} placeholder={tTable('search')} className="ps-9" />
            </div>
            {(status !== 'all' || statusChoices.length > 1) && (
              <OptionSelect fit aria-label={tTable('status')} value={status}
                onValueChange={(v) => { setStatus(v as StatusFilter); setFlipped(new Set()); }}
                options={[
                  { value: 'all', label: tTable('statusAll') },
                  ...statusChoices.map((g) => ({ value: g, label: g === 'other' ? tTable('statusOther') : tAds(`statusChip.${g}`) })),
                ]} />
            )}
          </div>
          {canManage && (
            <RowMoreMenu actions={[
              ...(limits?.length ? limits : [undefined]).map((limit) => ({
                label: limit ? t('setCapIn', { currency: limit.currency! }) : t('setCap'), icon: <ShieldAlert className="size-4" />, disabled: busy, onSelect: () => startEdit({ kind: 'cap', limit }),
              })),
              { label: t('refresh'), icon: <RefreshCw className="size-4" />, disabled: busy || refreshing === 'refreshing', onSelect: () => void refresh() },
            ]} />
          )}
        </div>
        <p className="px-4 text-xs text-muted-foreground">
          {limits?.some((l) => l.maxDailyBudget !== null) ? limits.filter((l) => l.maxDailyBudget !== null).map((l) => t('capIs', { amount: money(l.maxDailyBudget, l.currency) })).join(' · ')
            : view.maxDailyBudget !== null ? t('capIs', { amount: money(view.maxDailyBudget, primaryCurrency) }) : t('noCap')}
          {' · '}{view.syncedAt ? t('syncedAt', { time: when(view.syncedAt) }) : t('neverSynced')}
          <span role="status">{refreshing && <> · {t(refreshing)}</>}</span>
        </p>
      </div>

      <LimitsNeeded limits={limits} canManage={canManage} busy={busy} onSet={(limit) => startEdit({ kind: 'cap', limit })} />

      {unknown.length > 0 && (
        <div className="space-y-2 rounded-group border border-amber-500/40 bg-amber-500/5 p-4" data-testid="ad-changes-unknown">
          <p className="text-sm font-medium text-foreground">{t('unknownTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('unknownHelp')}</p>
          {unknown.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 basis-full sm:basis-0 sm:flex-1">
                {isElsewhere(c) && (
                  <span className="block text-xs text-muted-foreground">
                    {accountOf.has(c.objectId) ? t('inAccount', { account: accountOf.get(c.objectId)?.name ?? accountOf.get(c.objectId)!.adAccountId }) : t('otherAccount')}
                  </span>
                )}
                {t('changeLine', { name: c.objectName ?? c.objectId, field: fieldLabel(c.field), from: shown(c, c.fromValue), to: shown(c, c.toValue) })}
              </span>
              {canManage && (
                <>
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void reconcile(c, 'recheck')}>{t('recheck')}</Button>
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void reconcile(c, 'dismiss')}>{t('dismiss')}</Button>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {fullTree.length > 0 && tree.length === 0 ? (
        <p role="status" className="px-4 text-sm text-muted-foreground">{tTable('searchEmpty')}</p>
      ) : tree.length === 0 ? (
        <EmptyState icon={FolderKanban} title={t('empty')} body={t('emptyBody')} className="rounded-group border border-separator bg-grouped-surface" />
      ) : (
        <AdsList>
          {tree.map(({ campaign, adsets }) => {
            const kind = resultKindOf(campaign.objective);
            return (
              <Fragment key={campaign.id}>
                {row(campaign, 0, adsets.length > 0, kind)}
                {isOpen(campaign.id) && adsets.map(({ adset, ads }) => (
                  <Fragment key={adset.id}>
                    {row(adset, 1, ads.length > 0, kind)}
                    {isOpen(adset.id) && ads.map((ad) => row(ad, 2, false, kind))}
                  </Fragment>
                ))}
              </Fragment>
            );
          })}
        </AdsList>
      )}

      {recent.length > 0 && (
        <AdsList title={t('recentTitle')} data-testid="ad-changes-recent">
          {recent.map((c) => (
            <AdsRow
              key={c.id}
              leading={<AdsIcon icon={c.field === 'status' && c.toValue === 'PAUSED' ? Pause : CHANGE_ICONS[c.field]} />}
              name={c.objectName ?? c.objectId}
              detail={`${fieldLabel(c.field)} ${shown(c, c.fromValue)} → ${shown(c, c.toValue)}`}
              note={c.status === 'failed' && c.lastErrorCode ? <span className="text-destructive">{t('metaRefused', { code: c.lastErrorCode })}</span>
                : currencyRefused(c, currencyOf(c)) ? <span className="text-destructive">{tAds('create.errors.currency_not_supported')}</span>
                : (view.multiLogin || c.overLimit) && stoppedWhy(c, limitFor(view, currencyOf(c))) ? <StoppedNote change={c} limit={limitFor(view, currencyOf(c))} /> : undefined}
              value={(
                <>
                  <span className={cn('font-medium', c.status === 'applied' ? 'text-emerald-700 dark:text-emerald-300'
                    : c.status === 'failed' ? 'text-destructive' : 'text-foreground')}>{t(`changeStatus.${c.status}`)}</span>
                  {' · '}{when(c.createdAt)}
                </>
              )}
            />
          ))}
        </AdsList>
      )}

      <Sheet open={edit !== null} onOpenChange={(next) => { if (!next && !busy) setEdit(null); }}>
        <SheetContent side="right" size="md" className="gap-0 p-0">
          <SheetHeader className="border-b border-border/50 pe-12">
            <SheetTitle>{title}</SheetTitle>
            <SheetDescription>
              {edit?.kind === 'cap' ? t('capHelp') : t('editHelp')}
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {edit && (
            <div className="space-y-1">
              <Label htmlFor="ad-edit-value">
                {edit.kind === 'cap' || edit.kind === 'daily_budget' || edit.kind === 'lifetime_budget'
                  ? t('amountIn', { currency: editCurrency(edit, primaryCurrency) ?? '' }) : edit.kind === 'end_time' ? t('endDate') : t('name')}
              </Label>
              {edit.kind === 'end_time' ? (
                <DatePicker id="ad-edit-value" time variant="field" label={t('endDate')} value={draft} onChange={setDraft} />
              ) : (
                <Input id="ad-edit-value" value={draft} onChange={(e) => setDraft(e.target.value)}
                  inputMode={edit.kind === 'name' ? undefined : 'decimal'}
                  maxLength={edit.kind === 'name' ? 400 : 40} autoFocus />
              )}
              {(edit.kind === 'daily_budget' || edit.kind === 'lifetime_budget') && (
                <p className="text-xs text-muted-foreground">
                  {t('currentValue', { amount: money(edit.kind === 'daily_budget' ? edit.object.dailyBudget : edit.object.lifetimeBudget, edit.object.currency) })}
                  {limitFor(view, edit.object.currency).maxDailyBudget !== null && ` · ${t('capIs', { amount: money(limitFor(view, edit.object.currency).maxDailyBudget, limitFor(view, edit.object.currency).currency) })}`}
                </p>
              )}
              {edit.kind === 'end_time' && !edit.object.endTime && <p className="text-xs text-muted-foreground">{t('noEndDate')}</p>}
              {edit.kind === 'cap' && <p className="text-xs text-muted-foreground">{t('capClear')}</p>}
            </div>
          )}
          </div>
          <SheetFooter className="flex-row flex-wrap justify-end border-t border-border/50">
            <Button type="button" variant="outline" onClick={() => setEdit(null)} disabled={busy}>{t('cancel')}</Button>
            <Button type="button" onClick={() => void submit()} disabled={busy || (edit?.kind === 'end_time' && !draft)}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              {edit?.kind === 'cap' ? t('save') : t('sendChange')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
}
