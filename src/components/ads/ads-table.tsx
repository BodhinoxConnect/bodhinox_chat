'use client';

// The Ads tab: campaign, ad set or ad rows for the page's range and ad
// account, with spend, reach (for Meta's fixed ranges), impressions, CTR, the
// result each objective is bought for (chats, leads, link clicks, purchases)
// and its cost, chats Bodhinox saw start, and attributed purchases. Ads show
// their creative. It opens with the four figures a shop reads first (spend,
// results, cost per result, revenue); Columns adds the rest (also cost per
// 1,000 views, frequency and link clicks), and the CSV always holds every one.
// Search and a status filter narrow the loaded rows (and the CSV). Reads stored
// insights only (GET /api/meta-ads/ads); "Sync now"
// (admins, under "...") queues a refresh. "Retarget" on an ad row opens the segment builder
// prefilled with "clicked this ad"; "WhatsApp reply" makes a WhatsApp automation (off)
// that starts when someone writes in from that ad, and opens it to be finished.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { BarChart3, Columns3, Download, ImageOff, MessageCircleReply, RefreshCw, Search, Target } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { downloadCsv } from '@/components/analytics/insights/csv';
import { LoadingRows, MetricHeader, RowMoreMenu, StatusChip, statusTone } from '@/components/ads/ads-ui';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/ui/empty-state';
import { SegmentBuilderDialog } from '@/components/contacts/segment-builder-dialog';
import { authFetch } from '@/lib/auth/client';
import { channelPath } from '@/lib/channels/routes';
import type { AudienceCondition } from '@/lib/audience/filter';
import type { AdInsightSummary } from '@/lib/meta-ads/insights';
import { AdDetailDrawer } from './ad-detail-drawer';
import { cpm, ctr, formatMoneyValue, formatNumber, formatPercent, ratio, resultKindOf, type AdsRange } from './ads-shared';

export type AdRow = AdInsightSummary;
export type AdsLevel = 'campaign' | 'adset' | 'ad';

/** A Meta figure, or "-" when no insight row is stored for the range. */
export const formatCount = (value: number | null) => formatNumber(value);

/** Amount in the ad account currency when known, else a plain number. */
export function formatSpend(value: number, currency: string | null): string {
  return formatMoneyValue(value, currency);
}

/** The objective's own result for a row, and its label key. */
export function resultOf(row: AdRow): { value: number | null; kind: ReturnType<typeof resultKindOf> } {
  const kind = resultKindOf(row.objective);
  const value = kind === 'leads' ? row.leads : kind === 'link_clicks' ? row.linkClicks : kind === 'purchases' ? row.metaPurchases : row.conversationsStarted;
  return { value, kind };
}

/** Only ads bought for chats can start one; a website or lead form ad never sends the click an auto reply waits for. */
const startsChats = (row: AdRow) => resultOf(row).kind === 'conversations';
/** Where an ad's leads are listed; null for an ad that collects none. */
const leadsOf = (row: AdRow) => (startsChats(row) ? 'chats' : resultOf(row).kind === 'leads' ? 'forms' : null);

/** An ad's creative thumbnail, or a dashed placeholder when Meta has none. */
function AdThumb({ url, className }: { url: string | null; className: string }) {
  return url
    // Meta's signed creative URL (refreshed by each sync); a plain img keeps it off our image proxy.
    // eslint-disable-next-line @next/next/no-img-element
    ? <img src={url} alt="" className={cn('shrink-0 rounded-md border border-border object-cover', className)} loading="lazy" referrerPolicy="no-referrer" />
    : <span className={cn('flex shrink-0 items-center justify-center rounded-md border border-dashed border-border text-muted-foreground', className)}><ImageOff className="size-4" /></span>;
}

export interface AdsTableProps {
  /** Admins may queue a sync. */
  canManage: boolean;
  /** Agents and above may save a retargeting segment. */
  canSegment: boolean;
  range: AdsRange;
  /** null = every linked ad account. */
  adAccountId: string | null;
  /** Opens the leads one ad brought: from its chats or its form. */
  onSeeLeads: (row: AdRow, from: 'chats' | 'forms') => void;
  /** Opens Campaigns at this campaign, ad set or ad. */
  onOpenCampaigns: (row: AdRow) => void;
}

/** Columns a member may hide (name and status always show). Kept per browser. */
const OPTIONAL_COLUMNS = ['spend', 'reach', 'frequency', 'impressions', 'cpm', 'ctr', 'linkClicks', 'costPerClick', 'results', 'costPerResult', 'conversationsInBodhinox', 'purchases', 'revenue', 'roas'] as const;
type OptionalColumn = (typeof OPTIONAL_COLUMNS)[number];
const HIDDEN_KEY = 'bodhinox.ads.table.hidden';
/** The columns that existed when the hidden list was saved, so a newer one starts as its default. */
const KNOWN_KEY = 'bodhinox.ads.table.columns';
/** What a list saved without KNOWN_KEY had on offer. */
const FIRST_COLUMNS = ['spend', 'reach', 'impressions', 'ctr', 'costPerClick', 'results', 'costPerResult', 'conversationsInBodhinox', 'purchases', 'revenue', 'roas'];
/** Hidden until a member picks columns of their own. */
const DEFAULT_HIDDEN: OptionalColumn[] = ['reach', 'frequency', 'impressions', 'cpm', 'ctr', 'linkClicks', 'costPerClick', 'conversationsInBodhinox', 'purchases', 'roas'];

/** The hidden columns from what the browser saved (both values null on a first visit). */
export function hiddenColumns(saved: string | null, known: string | null): OptionalColumn[] {
  try {
    if (saved === null) return DEFAULT_HIDDEN;
    const value = JSON.parse(saved);
    if (!Array.isArray(value)) return DEFAULT_HIDDEN;
    const offered: unknown = known === null ? FIRST_COLUMNS : JSON.parse(known);
    const added = DEFAULT_HIDDEN.filter((c) => !(Array.isArray(offered) ? offered : FIRST_COLUMNS).includes(c));
    return [...value.filter((c): c is OptionalColumn => (OPTIONAL_COLUMNS as readonly string[]).includes(c)), ...added];
  } catch {
    return DEFAULT_HIDDEN;
  }
}

function readHidden(): OptionalColumn[] {
  try {
    return hiddenColumns(window.localStorage.getItem(HIDDEN_KEY), window.localStorage.getItem(KNOWN_KEY));
  } catch {
    return DEFAULT_HIDDEN;
  }
}

export type StatusFilter = 'all' | 'active' | 'paused' | 'rejected' | 'other';

/** The filter choice a row's status falls under; ended, unknown and the rest share "other". */
export function statusGroup(status: string | null): Exclude<StatusFilter, 'all'> {
  const tone = statusTone(status);
  return tone === 'active' || tone === 'paused' || tone === 'rejected' ? tone : 'other';
}

export function AdsTable({ canManage, canSegment, range, adAccountId, onSeeLeads, onOpenCampaigns }: AdsTableProps) {
  const t = useTranslations('Ads.table');
  const { formatWith } = useWorkspaceTime();
  const tAds = useTranslations('Ads');
  const [level, setLevel] = useState<AdsLevel>('campaign');
  const retargetAd = (row: AdRow) =>
    setRetarget({ conditions: [{ field: 'ad', op: 'clicked_any', adIds: [row.id] }], name: t('retargetName', { name: row.name ?? row.id }) });
  const router = useRouter();
  const [allRows, setRows] = useState<AdRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [replying, setReplying] = useState(false);
  const [status, setStatus] = useState<StatusFilter>('all');
  const wanted = search.trim().toLowerCase();
  const rows = allRows?.filter((r) => (!wanted || (r.name ?? '').toLowerCase().includes(wanted) || r.id === wanted)
    && (status === 'all' || statusGroup(r.status) === status)) ?? null;
  // Only the statuses these rows have (and the one picked); with a single kind there is nothing to filter.
  const present = new Set((allRows ?? []).map((r) => statusGroup(r.status)));
  const statusChoices = (['active', 'paused', 'rejected', 'other'] as const).filter((g) => present.has(g) || g === status);
  const showStatus = status !== 'all' || statusChoices.length > 1;
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [showReach, setShowReach] = useState(false);
  const [failed, setFailed] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [retarget, setRetarget] = useState<{ conditions: AudienceCondition[]; name: string } | null>(null);
  const [opened, setOpened] = useState<AdRow | null>(null);
  // Leads are kept per ad, not per campaign or ad set.
  const openedLeads = opened && level === 'ad' ? leadsOf(opened) : null;
  const [hidden, setHidden] = useState<OptionalColumn[]>(() => (typeof window === 'undefined' ? DEFAULT_HIDDEN : readHidden()));
  const show = (column: OptionalColumn) => !hidden.includes(column);
  const toggleColumn = (column: OptionalColumn) => {
    const next = hidden.includes(column) ? hidden.filter((c) => c !== column) : [...hidden, column];
    setHidden(next);
    try {
      window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
      window.localStorage.setItem(KNOWN_KEY, JSON.stringify(OPTIONAL_COLUMNS));
    } catch { /* storage blocked: this view only */ }
  };

  // An answer to an earlier choice is dropped: a campaign's row must never sit under "Ad".
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setFailed(false);
    setRows(null);
    try {
      const params = new URLSearchParams({ level, from: range.from, to: range.to, adAccountId: adAccountId ?? 'all' });
      const res = await authFetch(`/api/meta-ads/ads?${params.toString()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const body = (await res.json()) as { rows: AdRow[]; insightsSyncedAt: string | null; reachPreset: string | null };
      if (mine !== latest.current) return;
      setRows(body.rows);
      setSyncedAt(body.insightsSyncedAt);
      setShowReach(body.reachPreset !== null);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [level, range.from, range.to, adAccountId]);

  useEffect(() => {
    void load();
  }, [load]);

  const sync = async () => {
    setSyncing(true);
    try {
      const res = await authFetch('/api/meta-ads/ads/sync', { method: 'POST' });
      if (!res.ok) throw new Error();
      toast.success(t('syncQueued'));
    } catch {
      toast.error(t('syncFailed'));
    } finally {
      setSyncing(false);
    }
  };

  const autoReply = async (row: AdRow) => {
    setReplying(true);
    try {
      // The reply made on an earlier visit, instead of a second one.
      const known = await authFetch('/api/automations?channel=whatsapp', { cache: 'no-store' });
      if (!known.ok) throw new Error();
      const { automations = [] } = (await known.json()) as { automations?: { id: string; trigger_type: string; trigger_config: { ad_ids?: string[] } | null }[] };
      const mine = automations.find((a) => a.trigger_type === 'ad_click' && a.trigger_config?.ad_ids?.includes(row.id));
      if (mine) { router.push(channelPath('whatsapp', 'automations', mine.id)); return; }
      const res = await authFetch('/api/automations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: t('autoReplyName', { ad: row.name ?? row.id }).slice(0, 100), channel: 'whatsapp',
          trigger_type: 'ad_click', trigger_config: { ad_ids: [row.id] }, is_active: false,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { automation?: { id: string } };
      if (!res.ok || !body.automation?.id) throw new Error();
      router.push(channelPath('whatsapp', 'automations', body.automation.id));
    } catch {
      toast.error(t('autoReplyFailed'));
      setReplying(false);
    }
  };

  const exportCsv = () => {
    if (!rows?.length) return;
    const cols: { key: OptionalColumn | 'name' | 'id' | 'status' | 'currency'; label: string; value: (r: AdRow) => unknown }[] = [
      { key: 'name', label: nameHeader, value: (r) => r.name ?? '' },
      { key: 'id', label: 'ID', value: (r) => r.id },
      { key: 'status', label: t('status'), value: (r) => r.status ?? '' },
      { key: 'currency', label: t('currency'), value: (r) => r.currency ?? '' },
      { key: 'spend', label: t('spend'), value: (r) => r.spend ?? '' },
      { key: 'reach', label: t('reach'), value: (r) => r.reach ?? '' },
      { key: 'frequency', label: t('frequency'), value: (r) => r.frequency?.toFixed(2) ?? '' },
      { key: 'impressions', label: t('impressions'), value: (r) => r.impressions ?? '' },
      { key: 'cpm', label: t('cpm'), value: (r) => { const v = cpm(r.spend, r.impressions); return v === null ? '' : v.toFixed(2); } },
      { key: 'ctr', label: t('ctr'), value: (r) => { const v = ctr(r.clicks, r.impressions); return v === null ? '' : v.toFixed(2); } },
      { key: 'linkClicks', label: t('linkClicks'), value: (r) => r.linkClicks ?? '' },
      { key: 'costPerClick', label: t('costPerClick'), value: (r) => { const v = ratio(r.spend, r.clicks); return v === null ? '' : v.toFixed(2); } },
      { key: 'results', label: t('results'), value: (r) => resultOf(r).value ?? '' },
      { key: 'costPerResult', label: t('costPerResult'), value: (r) => { const v = ratio(r.spend, resultOf(r).value); return v === null ? '' : v.toFixed(2); } },
      { key: 'conversationsInBodhinox', label: t('conversationsInBodhinox'), value: (r) => r.conversationsInBodhinox },
      { key: 'purchases', label: t('purchases'), value: (r) => r.purchases },
      { key: 'revenue', label: t('revenue'), value: (r) => r.revenue ?? '' },
      { key: 'roas', label: t('roas'), value: (r) => (r.revenue !== null && r.spend ? (r.revenue / r.spend).toFixed(2) : '') },
    ];
    const kept = cols.filter((c) => (c.key !== 'reach' && c.key !== 'frequency') || showReach);
    downloadCsv(`ads ${level} ${range.from} ${range.to}`, kept.map((c) => c.label), rows.map((r) => kept.map((c) => c.value(r))));
  };

  const nameHeader = level === 'ad' ? t('ad') : level === 'adset' ? t('adset') : t('campaign');
  const th = 'px-4 py-2.5 font-medium';
  const num = 'px-4 py-3 text-end tabular-nums';

  return (
    <div data-support-area="ads.campaigns.ads-table" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<AdsLevel>
          aria-label={t('level')}
          value={level}
          onValueChange={setLevel}
          options={[
            { value: 'campaign', label: t('levelCampaign') },
            { value: 'adset', label: t('levelAdset') },
            { value: 'ad', label: t('levelAd') },
          ]}
        />
        <div className="flex flex-wrap items-center gap-1 max-sm:w-full">
          <div className={cn('relative min-w-0 flex-1 sm:w-52 sm:flex-none', showStatus && 'max-sm:basis-full')}>
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input type="search" value={search} maxLength={200} onChange={(e) => setSearch(e.target.value)} aria-label={t('search')} placeholder={t('search')} className="ps-9" />
          </div>
          {showStatus && (
            <OptionSelect
              fit
              aria-label={t('status')}
              value={status}
              onValueChange={(v) => setStatus(v as StatusFilter)}
              options={[
                { value: 'all', label: t('statusAll') },
                ...statusChoices.map((g) => ({ value: g, label: g === 'other' ? t('statusOther') : tAds(`statusChip.${g}`) })),
              ]}
            />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button type="button" variant="outline" size="sm" className="max-sm:hidden" data-testid="ads-columns" />}>
              <Columns3 className="size-3.5" /> {t('columns')}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {OPTIONAL_COLUMNS.filter((c) => (c !== 'reach' && c !== 'frequency') || showReach).map((c) => (
                <DropdownMenuCheckboxItem key={c} checked={show(c)} onCheckedChange={() => toggleColumn(c)}>{t(c)}</DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <RowMoreMenu actions={[
            { label: t('export'), icon: <Download className="size-4" />, disabled: !rows?.length, onSelect: exportCsv },
            ...(canManage ? [{ label: t('sync'), icon: <RefreshCw className="size-4" />, disabled: syncing, onSelect: () => void sync() }] : []),
          ]} />
        </div>
      </div>

      {!rows && !failed && <LoadingRows />}
      {failed && (
        <div className="flex items-center gap-2 text-sm text-destructive">
          {tAds('loadFailed')}
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>{tAds('retry')}</Button>
        </div>
      )}
      {allRows && allRows.length > 0 && rows?.length === 0 && <p role="status" className="px-4 text-sm text-muted-foreground">{t('searchEmpty')}</p>}
      {allRows && allRows.length === 0 && <EmptyState icon={BarChart3} title={t('empty')} body={t('emptyBody')} className="rounded-group border border-separator bg-grouped-surface" />}
      {rows && rows.length > 0 && (
        <div className="sm:hidden" data-testid="ads-cards">
        <GroupedList>
          {rows.map((row) => {
            const result = resultOf(row);
            const spend = row.spend == null ? formatCount(null) : formatSpend(row.spend, row.currency);
            const metrics = [
              `${t('spend')} ${spend}`,
              `${formatCount(result.value)} ${t(`resultKinds.${result.kind}`)}`,
              `${t('costPerResult')} ${formatMoneyValue(ratio(row.spend, result.value), row.currency)}`,
              ...(row.revenue !== null && row.spend ? [`${t('roas')} ${t('roasValue', { value: (row.revenue / row.spend).toFixed(2) })}`] : []),
            ].join(' · ');
            const open = () => setOpened(row);
            // With Retarget on offer the row's actions sit in its "more" menu; otherwise the row opens the details.
            const retargetRow = level === 'ad' && canSegment;
            return (
              <GroupedListRow
                key={row.id}
                title={<span className="whitespace-normal wrap-anywhere">{row.name ?? row.id}</span>}
                subtitle={<span className="whitespace-normal">{metrics}</span>}
                leading={level === 'ad' ? <AdThumb url={row.thumbnailUrl} className="size-7" /> : undefined}
                onClick={retargetRow ? undefined : open}
                chevron={!retargetRow}
                trailing={
                  <span className="flex items-center gap-1">
                    <StatusChip status={row.status} />
                    {retargetRow && (
                      <RowMoreMenu actions={[
                        { label: t('openDetails', { name: row.name ?? row.id }), icon: <BarChart3 className="size-4" />, onSelect: open },
                        { label: tAds('retarget'), icon: <Target className="size-4" />, onSelect: () => retargetAd(row) },
                        ...(startsChats(row) ? [{ label: t('autoReply'), icon: <MessageCircleReply className="size-4" />, disabled: replying, onSelect: () => void autoReply(row) }] : []),
                      ]} />
                    )}
                  </span>
                }
              />
            );
          })}
        </GroupedList>
        </div>
      )}
      {rows && rows.length > 0 && (
        <div className="hidden overflow-x-auto rounded-group border border-separator bg-grouped-surface sm:block">
          <table className="w-full text-sm">
            <thead className="border-b border-separator text-start text-xs text-muted-foreground [&_th]:text-start">
              <tr>
                <th className={th}>{nameHeader}</th>
                <th className={th}>{t('status')}</th>
                {show('spend') && <th className={`${th} text-end!`}>{t('spend')}</th>}
                {showReach && show('reach') && <th className={`${th} text-end!`}><MetricHeader label={t('reach')} help={t('help.reach')} /></th>}
                {showReach && show('frequency') && <th className={`${th} text-end!`}><MetricHeader label={t('frequency')} help={t('help.frequency')} /></th>}
                {show('impressions') && <th className={`${th} text-end!`}><MetricHeader label={t('impressions')} help={t('help.impressions')} /></th>}
                {show('cpm') && <th className={`${th} text-end!`}><MetricHeader label={t('cpm')} help={t('help.cpm')} /></th>}
                {show('ctr') && <th className={`${th} text-end!`}><MetricHeader label={t('ctr')} help={t('help.ctr')} /></th>}
                {show('linkClicks') && <th className={`${th} text-end!`}>{t('linkClicks')}</th>}
                {show('costPerClick') && <th className={`${th} text-end!`}><MetricHeader label={t('costPerClick')} help={t('help.costPerClick')} /></th>}
                {show('results') && <th className={`${th} text-end!`}><MetricHeader label={t('results')} help={t('help.results')} /></th>}
                {show('costPerResult') && <th className={`${th} text-end!`}><MetricHeader label={t('costPerResult')} help={t('help.costPerResult')} /></th>}
                {show('conversationsInBodhinox') && <th className={`${th} text-end!`}>{t('conversationsInBodhinox')}</th>}
                {show('purchases') && <th className={`${th} text-end!`}>{t('purchases')}</th>}
                {show('revenue') && <th className={`${th} text-end!`}>{t('revenue')}</th>}
                {show('roas') && <th className={`${th} text-end!`}><MetricHeader label={t('roas')} help={t('help.roas')} /></th>}
                {level === 'ad' && canSegment && <th className="px-3 py-2"><span className="sr-only">{tAds('moreActions')}</span></th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const result = resultOf(row);
                return (
                  // The name is the button for the keyboard; a click anywhere else on the row opens it too.
                  <tr key={row.id} onClick={(e) => { if (!(e.target as Element).closest('button, a')) setOpened(row); }}
                    className="cursor-pointer transition-colors duration-150 not-first:border-t not-first:border-separator hover:bg-muted/60">
                    <td className="min-w-44 px-4 py-3">
                      <div className="flex items-center gap-3">
                        {level === 'ad' && <AdThumb url={row.thumbnailUrl} className="size-10" />}
                        <div className="min-w-0">
                          {/* The whole row opens the detail drawer: KPIs, the last 14 days and Meta's id. */}
                          <button
                            type="button"
                            onClick={() => setOpened(row)}
                            aria-label={t('openDetails', { name: row.name ?? row.id })}
                            className="cursor-pointer rounded-sm text-start text-[15px] font-semibold text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                          >
                            {row.name ?? row.id}
                          </button>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3"><StatusChip status={row.status} /></td>
                    {show('spend') && <td className={num}>{row.spend == null ? formatCount(null) : formatSpend(row.spend, row.currency)}</td>}
                    {showReach && show('reach') && <td className={num}>{formatCount(row.reach)}</td>}
                    {showReach && show('frequency') && <td className={num}>{row.frequency === null ? '-' : row.frequency.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 2 })}</td>}
                    {show('impressions') && <td className={num}>{formatCount(row.impressions)}</td>}
                    {show('cpm') && <td className={num}>{formatMoneyValue(cpm(row.spend, row.impressions), row.currency)}</td>}
                    {show('ctr') && <td className={num}>{formatPercent(ctr(row.clicks, row.impressions))}</td>}
                    {show('linkClicks') && <td className={num}>{formatCount(row.linkClicks)}</td>}
                    {show('costPerClick') && <td className={num}>{formatMoneyValue(ratio(row.spend, row.clicks), row.currency)}</td>}
                    {show('results') && <td className={num}>
                      {formatCount(result.value)}
                      <div className="text-xs font-normal text-muted-foreground">{t(`resultKinds.${result.kind}`)}</div>
                    </td>}
                    {show('costPerResult') && <td className={num}>{formatMoneyValue(ratio(row.spend, result.value), row.currency)}</td>}
                    {show('conversationsInBodhinox') && <td className={num}>{row.conversationsInBodhinox.toLocaleString()}</td>}
                    {show('purchases') && <td className={num}>{row.purchases.toLocaleString()}</td>}
                    {show('revenue') && <td className={num}>
                      {row.revenue === null ? '-' : formatMoneyValue(row.revenue, row.currency)}
                      {row.sales > 0 && <div className="text-xs font-normal text-muted-foreground">{t('sales', { count: row.sales })}</div>}
                    </td>}
                    {show('roas') && <td className={num}>{row.revenue !== null && row.spend ? t('roasValue', { value: (row.revenue / row.spend).toFixed(2) }) : '-'}</td>}
                    {level === 'ad' && canSegment && (
                      <td className="px-4 py-3 text-end whitespace-nowrap">
                        {startsChats(row) && (
                          <Button type="button" variant="ghost" size="sm" disabled={replying} onClick={() => void autoReply(row)}>
                            <MessageCircleReply className="size-3.5" /> {t('autoReply')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => retargetAd(row)}
                        >
                          <Target className="size-3.5" /> {tAds('retarget')}
                        </Button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {rows && (
        <p className="px-4 text-xs text-muted-foreground">
          {syncedAt ? t('syncedAt', { time: formatWith(syncedAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('neverSynced')}
        </p>
      )}

      <AdDetailDrawer row={opened} level={level} adAccountId={opened?.adAccountId ?? adAccountId} range={range}
        onSeeLeads={opened && openedLeads ? () => onSeeLeads(opened, openedLeads) : undefined}
        onOpenCampaigns={() => { if (opened) onOpenCampaigns(opened); }}
        onClose={() => setOpened(null)} />

      <SegmentBuilderDialog
        open={retarget !== null}
        onOpenChange={(open) => {
          if (!open) setRetarget(null);
        }}
        segment={null}
        tags={[]}
        lists={[]}
        campaigns={[]}
        customFields={[]}
        initialConditions={retarget?.conditions}
        initialName={retarget?.name}
        onSaved={() => toast.success(t('retargetSaved'))}
      />
    </div>
  );
}
