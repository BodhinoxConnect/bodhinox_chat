'use client';

// The Campaigns tab (ad management, phase A): the connected ad account's
// campaigns, ad sets and ads as a tree, with Meta's delivery status, budget,
// end date and the last 30 days' spend and chats. Admins can pause / resume,
// change a budget or an ad set's end date, and rename, each after a confirm
// step that states the exact change. Changes are sent by the worker; while one
// is on its way the panel refreshes itself. A change whose outcome Meta left
// unclear is listed for an admin to check again or dismiss. A workspace daily
// budget cap stops anyone from setting (or resuming at) a higher budget.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays, ChevronDown, ChevronRight, FolderKanban, Loader2, Megaphone, MessageCircle, MousePointerClick,
  Pause, Pencil, Play, RefreshCw, ShieldAlert, ShoppingBag, UserPlus, Wallet, type LucideIcon,
} from 'lucide-react';
import { AdsIcon, AdsList, AdsRow, LoadingRows, RowMoreMenu, StatusChip } from '@/components/ads/ads-ui';
import { EmptyState } from '@/components/ui/empty-state';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fromZonedInput, toZonedInput } from '@/lib/time/workspace-time';

import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { DatePicker } from '@/components/ui/date-picker';
import { Label } from '@/components/ui/label';
import { formatSpend } from '@/components/ads/ads-table';
import { authFetch } from '@/lib/auth/client';
import { isCurrencyCode, minorToDecimalString, parseMoney } from '@/lib/commerce/money';
import { formatMoney } from '@/lib/format/money';
import type { AdChangeDto, AdChangeField, AdManageView, AdObjectDto } from '@/lib/meta-ads/manage';
import { cn } from '@/lib/utils';

type Edit =
  | { kind: 'status'; object: AdObjectDto; value: 'ACTIVE' | 'PAUSED' }
  | { kind: 'daily_budget' | 'lifetime_budget'; object: AdObjectDto }
  | { kind: 'end_time'; object: AdObjectDto }
  | { kind: 'name'; object: AdObjectDto }
  | { kind: 'cap' };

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

/** What a budget field starts with: plain digits parseMoney reads back, never the region's format ("1.234,50" would save 100 times too much). */
export const amountDraft = (minor: number | null | undefined, currency: string | null | undefined) =>
  minor != null && currency && isCurrencyCode(currency) ? minorToDecimalString(minor, currency) : '';

/** A datetime-local value (YYYY-MM-DDTHH:mm) in the workspace zone for an ISO time (default: a week from now). */
const localInput = (iso: string | null, timeZone: string) =>
  toZonedInput(iso ? new Date(iso) : new Date(Date.now() + 7 * 86_400_000), timeZone);

export function CampaignsPanel({ canManage, adAccountId = null, focusId = null }: {
  canManage: boolean;
  adAccountId?: string | null;
  /** The campaign, ad set or ad to open at (from an ad's details). */
  focusId?: string | null;
}) {
  const t = useTranslations('Ads.manage');
  const { formatWith, timeZone } = useWorkspaceTime();
  const when = (iso: string) => formatWith(iso, { dateStyle: 'medium', timeStyle: 'short' });
  const tAds = useTranslations('Ads');
  const [view, setView] = useState<AdManageView | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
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

  const currency = view?.currency ?? null;
  const canChange = canManage && !!view?.manageEnabled && (view?.missingScopes.length ?? 1) === 0;
  const openChange = useMemo(() => {
    const map = new Map<string, AdChangeDto>();
    for (const c of view?.changes ?? []) if (c.status === 'queued' || c.status === 'unknown') map.set(`${c.objectId}:${c.field}`, c);
    return map;
  }, [view]);

  const tree = useMemo(() => {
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

  const toggle = (id: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const startEdit = (next: Edit) => {
    setEdit(next);
    if (next.kind === 'daily_budget' || next.kind === 'lifetime_budget') {
      const minor = next.kind === 'daily_budget' ? next.object.dailyBudget : next.object.lifetimeBudget;
      setDraft(amountDraft(minor, currency));
    } else if (next.kind === 'end_time') setDraft(localInput(next.object.endTime, timeZone));
    else if (next.kind === 'name') setDraft(next.object.name ?? '');
    else if (next.kind === 'cap') {
      setDraft(amountDraft(view?.maxDailyBudget, currency));
    }
  };

  const errorMessage = async (res: Response) => {
    const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
    return typeof body?.message === 'string' ? body.message : t('failed');
  };

  /** The value sent to the API, or null (with a toast) when the input is not usable. */
  const valueOf = (current: Edit): string | number | null => {
    if (current.kind === 'status') return current.value;
    if (current.kind === 'name') return draft.trim() || null;
    if (current.kind === 'end_time') {
      return fromZonedInput(draft, timeZone)?.toISOString() ?? null;
    }
    if (!currency || !isCurrencyCode(currency)) return null;
    try {
      return parseMoney(draft, currency);
    } catch {
      return null;
    }
  };

  const submit = async () => {
    if (!edit) return;
    if (edit.kind === 'cap' && draft.trim() === '') return saveCap(null);
    const value = valueOf(edit);
    if (value === null || value === 0) {
      toast.error(t('invalidValue'));
      return;
    }
    if (edit.kind === 'cap') return saveCap(value as number);
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/manage/changes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ objectId: edit.object.id, field: edit.kind, value: String(value) }),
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
        body: JSON.stringify({ maxDailyBudget: cap }),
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
    if (change.field === 'daily_budget' || change.field === 'lifetime_budget') return money(Number(value), currency);
    if (change.field === 'end_time') return when(value);
    if (change.field === 'status') return t(`status.${value === 'ACTIVE' ? 'active' : 'paused'}`);
    return value;
  };

  const budgetCell = (o: AdObjectDto) =>
    o.dailyBudget !== null ? t('perDay', { amount: money(o.dailyBudget, currency) })
      : o.lifetimeBudget !== null ? t('total', { amount: money(o.lifetimeBudget, currency) }) : '-';

  /** One figure at the end of a row: the number over its label, one line on a phone. */
  const figure = (label: string, value: string | null, width = 'sm:min-w-24') => (
    <span className={cn('flex flex-wrap items-baseline gap-x-1.5 sm:flex-col sm:items-end sm:gap-x-0', width, value === null && 'max-sm:hidden')}>
      <bdi className="text-[15px] font-semibold text-foreground tabular-nums sm:whitespace-nowrap">{value ?? '-'}</bdi>
      <span className="text-xs">{label}</span>
    </span>
  );

  const row = (o: AdObjectDto, depth: number, expandable: boolean) => {
    const pending = openChange.get(`${o.id}:status`);
    const paused = o.status === 'PAUSED';
    const changeable = o.status === 'ACTIVE' || o.status === 'PAUSED';
    const icon = OBJECTIVE_ICONS[o.objective ?? ''] ?? Megaphone;
    const budget = budgetCell(o);
    return (
      <li key={o.id} data-ad-object={o.level} ref={o.id === focusId ? showFocused : undefined}
        className={cn(
          o.id === focusId && 'bg-muted/60',
          'relative flex min-h-14 min-w-0 items-center gap-3 py-2.5 pe-4 transition-colors duration-150 hover:bg-muted/60 not-first:before:start-17',
          'not-first:before:absolute not-first:before:end-0 not-first:before:top-0 not-first:before:h-px not-first:before:bg-separator',
          // Ad sets and ads start where the campaign's text does.
          depth === 0 ? 'ps-4' : depth === 1 ? 'ps-17' : 'ps-17 sm:ps-24',
        )}>
        {depth === 0 && <AdsIcon icon={icon} />}
        {o.level === 'ad' && o.thumbnailUrl && (
          // Meta's signed creative URL (refreshed by each sync).
          // eslint-disable-next-line @next/next/no-img-element
          <img src={o.thumbnailUrl} alt="" className="size-10 shrink-0 rounded-[11px] border border-border object-cover" loading="lazy" referrerPolicy="no-referrer" />
        )}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1.5">
          <div className="min-w-0 flex-1 basis-40 wrap-anywhere">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              {/* The arrow stays beside the name; only the status may move to the next line. */}
              <span className="flex max-w-full min-w-0 items-center gap-2">
                <span title={o.id} className="min-w-0 text-[15px] font-semibold text-foreground">{o.name ?? o.id}</span>
                {expandable && (
                  <button type="button" onClick={() => toggle(o.id)} aria-expanded={open.has(o.id)}
                    aria-label={open.has(o.id) ? t('collapse') : t('expand')}
                    className="grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:size-11">
                    {open.has(o.id) ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4 rtl:-scale-x-100" />}
                  </button>
                )}
              </span>
              <StatusChip status={o.effectiveStatus ?? o.status} reason={o.reviewFeedback} />
            </div>
            <div className="text-[13px] text-muted-foreground">
              <p>
                {t(`levels.${o.level}`)}
                {o.level === 'adset' && o.destinationType && <> · {t.has(`destinations.${o.destinationType}`) ? t(`destinations.${o.destinationType}`) : o.destinationType}</>}
              </p>
              {o.endTime && <p>{t('ends')} {formatWith(o.endTime, { dateStyle: 'medium' })}</p>}
            </div>
            {o.reviewFeedback && (
              <p className="mt-1 max-w-80 text-xs text-destructive" data-testid="ad-review-feedback">{t('reviewReason', { reason: o.reviewFeedback })}</p>
            )}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-muted-foreground sm:justify-end sm:text-end">
            {figure(t('budget'), budget === '-' ? null : budget, 'sm:min-w-28')}
            {figure(t('spend30'), o.spend === null ? null : formatSpend(o.spend, currency))}
            {figure(t('chats30'), o.conversationsStarted === null ? null : o.conversationsStarted.toLocaleString())}
          </div>
          {canChange && (
            // Always there from sm up, so the figures line up whether or not the row can be paused.
            <div className={cn('flex justify-end sm:ms-auto sm:w-24', !changeable && 'max-sm:hidden')}>
              {changeable && (
                <Button type="button" variant="outline" size="sm" disabled={!!pending || busy}
                  onClick={() => startEdit({ kind: 'status', object: o, value: paused ? 'ACTIVE' : 'PAUSED' })}>
                  {pending ? <Loader2 className="size-3.5 animate-spin" /> : paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                  {paused ? t('resume') : t('pause')}
                </Button>
              )}
            </div>
          )}
        </div>
        {canChange && (
          <RowMoreMenu label={tAds('actionsFor', { name: o.name ?? o.id })} actions={[
            ...(o.dailyBudget !== null ? [{ label: t('changeDaily'), onSelect: () => startEdit({ kind: 'daily_budget', object: o }) }] : []),
            ...(o.lifetimeBudget !== null ? [{ label: t('changeLifetime'), onSelect: () => startEdit({ kind: 'lifetime_budget', object: o }) }] : []),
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
  const recent = view.changes.filter((c) => c.status !== 'unknown').slice(0, 8);
  const title = edit?.kind === 'cap' ? t('capTitle')
    : edit?.kind === 'status' ? t(edit.value === 'ACTIVE' ? 'confirmResume' : 'confirmPause', { name: edit.object.name ?? edit.object.id })
    : edit ? t(`edit.${edit.kind}`, { name: edit.object.name ?? edit.object.id }) : '';

  return (
    <div data-support-area="ads.campaigns.structure" className="space-y-4" data-testid="campaigns-panel">
      {!view.manageEnabled && <p className="rounded-xl bg-muted p-3 text-sm text-muted-foreground">{t('manageOff')}</p>}
      {view.manageEnabled && view.missingScopes.length > 0 && (
        <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-300">
          {t('missingScopes', { scopes: view.missingScopes.join(', ') })}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {view.maxDailyBudget !== null ? t('capIs', { amount: money(view.maxDailyBudget, currency) }) : t('noCap')}
        </p>
        {canManage && (
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => startEdit({ kind: 'cap' })} disabled={busy}>
              <ShieldAlert className="size-3.5" /> {t('setCap')}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => void refresh()} disabled={busy}>
              <RefreshCw className="size-3.5" /> {t('refresh')}
            </Button>
          </div>
        )}
      </div>

      {unknown.length > 0 && (
        <div className="space-y-2 rounded-group border border-amber-500/40 bg-amber-500/5 p-4" data-testid="ad-changes-unknown">
          <p className="text-sm font-medium text-foreground">{t('unknownTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('unknownHelp')}</p>
          {unknown.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 basis-full sm:basis-0 sm:flex-1">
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

      {tree.length === 0 ? (
        <EmptyState icon={FolderKanban} title={t('empty')} body={t('emptyBody')} className="rounded-group border border-separator bg-grouped-surface" />
      ) : (
        <AdsList>
          {tree.map(({ campaign, adsets }) => (
            <Fragment key={campaign.id}>
              {row(campaign, 0, adsets.length > 0)}
              {open.has(campaign.id) && adsets.map(({ adset, ads }) => (
                <Fragment key={adset.id}>
                  {row(adset, 1, ads.length > 0)}
                  {open.has(adset.id) && ads.map((ad) => row(ad, 2, false))}
                </Fragment>
              ))}
            </Fragment>
          ))}
        </AdsList>
      )}

      <p className="px-4 text-xs text-muted-foreground">{view.syncedAt ? t('syncedAt', { time: when(view.syncedAt) }) : t('neverSynced')}</p>

      {recent.length > 0 && (
        <AdsList title={t('recentTitle')} data-testid="ad-changes-recent">
          {recent.map((c) => (
            <AdsRow
              key={c.id}
              leading={<AdsIcon icon={c.field === 'status' && c.toValue === 'PAUSED' ? Pause : CHANGE_ICONS[c.field]} />}
              name={c.objectName ?? c.objectId}
              detail={`${fieldLabel(c.field)} ${shown(c, c.fromValue)} → ${shown(c, c.toValue)}`}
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
              {edit?.kind === 'cap' ? t('capHelp')
                : edit?.kind === 'status' ? t(edit.value === 'ACTIVE' ? 'resumeHelp' : 'pauseHelp')
                : t('editHelp')}
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {edit && edit.kind !== 'status' && (
            <div className="space-y-1">
              <Label htmlFor="ad-edit-value">
                {edit.kind === 'cap' || edit.kind === 'daily_budget' || edit.kind === 'lifetime_budget'
                  ? t('amountIn', { currency: currency ?? '' }) : edit.kind === 'end_time' ? t('fields.end_time') : t('fields.name')}
              </Label>
              {edit.kind === 'end_time' ? (
                <DatePicker id="ad-edit-value" time variant="field" label={t('fields.end_time')} value={draft} onChange={setDraft} />
              ) : (
                <Input id="ad-edit-value" value={draft} onChange={(e) => setDraft(e.target.value)}
                  inputMode={edit.kind === 'name' ? undefined : 'decimal'}
                  maxLength={edit.kind === 'name' ? 400 : 40} autoFocus />
              )}
              {(edit.kind === 'daily_budget' || edit.kind === 'lifetime_budget') && (
                <p className="text-xs text-muted-foreground">
                  {t('currentValue', { amount: money(edit.kind === 'daily_budget' ? edit.object.dailyBudget : edit.object.lifetimeBudget, currency) })}
                  {view.maxDailyBudget !== null && ` · ${t('capIs', { amount: money(view.maxDailyBudget, currency) })}`}
                </p>
              )}
              {edit.kind === 'cap' && <p className="text-xs text-muted-foreground">{t('capClear')}</p>}
            </div>
          )}
          </div>
          <SheetFooter className="flex-row flex-wrap justify-end border-t border-border/50">
            <Button type="button" variant="ghost" onClick={() => setEdit(null)} disabled={busy}>{t('cancel')}</Button>
            <Button type="button" onClick={() => void submit()} disabled={busy}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              {edit?.kind === 'cap' ? t('save') : edit?.kind === 'status' ? (edit.value === 'ACTIVE' ? t('resume') : t('pause')) : t('sendChange')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
}
