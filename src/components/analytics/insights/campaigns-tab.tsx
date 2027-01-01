'use client';

/**
 * Analytics > Campaigns: how broadcasts and automations performed. Headline
 * figures, the funnel from sent to order (counts or rates), the busiest
 * automations by runs or click rate (each links to its editor), runs by kind,
 * the period's broadcasts (select one for its own funnel and export), then the
 * Meta charges, the flow drop-off and the comparisons. Answers are counted
 * for WhatsApp only, so Instagram campaigns are left out of the reply figures; SMS campaigns are not in this report. Orders and revenue are the 7-day attribution of the newest 50
 * campaigns (/api/broadcasts/sales), shown from agent up: a viewer cannot read orders. Owners and admins also see what the
 * period's messages cost at Meta (MessageCostsCard). While CAMPAIGN_REPORTS_ENABLED is on, `reports` in the campaigns' answer says so:
 * messages outside campaigns by tag, and a line per A/B version in a campaign's download (backlog 312).
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Download } from 'lucide-react';
import { toast } from 'sonner';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useAuth } from '@/hooks/use-auth';
import { useAreaAccess } from '@/hooks/use-area';
import { hasMinRole } from '@/lib/auth/roles';
import { authFetch } from '@/lib/auth/client';
import { formatMoney } from '@/lib/format/money';
import type { AutomationRunRow, AutomationStats } from '@/lib/analytics/insights';
import type { CampaignFunnel, FlowStats, FunnelCounts } from '@/lib/analytics/queries';
import type { CampaignSales } from '@/lib/broadcasts/attribution';
import { CompareSection, countsReplies } from '@/components/analytics/compare-section';
import { FlowDropOff } from '@/components/analytics/flow-dropoff';
import { Block, PageGrid } from '@/components/analytics/kit/block';
import { FunnelSteps, type FunnelStep } from '@/components/analytics/kit/funnel-steps';
import { MetricStrip, type Metric } from '@/components/analytics/kit/metric-strip';
import { ShareBar } from '@/components/analytics/kit/share-bar';
import { DataTable, reportQuery, useReport } from '@/components/analytics/shared';
import { channelPath } from '@/lib/channels/routes';
import { BarList, CHART_COLORS } from './charts';
import { useAnalyticsFilters } from './context';
import { MessageCostsCard } from './message-costs-card';
import { MessagesByTag } from './messages-by-tag';
import { downloadCsv } from './csv';
import { useDelta, usePercent } from './format';
import { Empty, MiniToggle, SortableTable, type Column } from './parts';

interface CampaignsResponse {
  range: { startDay: string; endDay: string; days: number; timezone: string };
  funnel: CampaignFunnel;
  previous: { totals: FunnelCounts; answers: Sends; count: number };
  reports?: true;
}
type Broadcast = CampaignFunnel['broadcasts'][number];
type Sales = Record<string, CampaignSales>;
type Sends = CampaignFunnel['answers'];

const STEPS = ['sent', 'delivered', 'read', 'replied', 'clicked', 'failed'] as const;
const ratio = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : null);
/** The most campaigns one sales request takes (the route refuses more). */
const SALES_LIMIT = 50;

/** The campaigns whose sales are asked for: the newest by send time, undated last. */
export function salesIds(broadcasts: readonly { id: string; at: string | null }[]): string[] {
  return [...broadcasts].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')).slice(0, SALES_LIMIT).map((b) => b.id);
}

/** Sales per campaign; null while loading or after a failure, so the screen shows dashes and nothing else breaks. */
function useCampaignSales(ids: string[]): Sales | null {
  const key = ids.join(',');
  const [result, setResult] = useState<{ key: string; sales: Sales } | null>(null);
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    authFetch(`/api/broadcasts/sales?ids=${key}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const { sales } = (await response.json()) as { sales: Sales };
        if (!controller.signal.aborted) setResult({ key, sales });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [key]);
  return result?.key === key ? result.sales : null;
}

/** Orders and revenue of several campaigns together; currencies are listed apart, never added. */
function totalSales(sales: Sales, ids: string[]): CampaignSales {
  const byCurrency = new Map<string, number>();
  let orders = 0;
  for (const id of ids) {
    orders += sales[id]?.orders ?? 0;
    for (const r of sales[id]?.revenue ?? []) byCurrency.set(r.currency, (byCurrency.get(r.currency) ?? 0) + r.minor);
  }
  return { orders, revenue: [...byCurrency].map(([currency, minor]) => ({ currency, minor })) };
}

/** Where an automation is edited. */
export function automationHref(a: Pick<AutomationRunRow, 'id' | 'kind' | 'channel'>): string {
  if (a.kind === 'flow') return `/flows/${a.id}`;
  if (a.kind === 'rule') return channelPath(a.channel === 'instagram' ? 'instagram' : 'whatsapp', 'automations', a.id);
  return a.channel === 'instagram' ? `/instagram/sequences/${a.id}` : '/automation/sequences';
}

/** Sent to order. `ordersOf` is the delivered count of the campaigns the orders were counted for; `orders` undefined leaves the step out.
 * `answers`: the sends whose answers are counted; without any there is no such step. */
function useFunnelSteps() {
  const t = useTranslations('Analytics.insights.campaigns');
  const ts = useTranslations('Analytics.campaigns.stage');
  const percent = usePercent();
  return (counts: FunnelCounts, orders: number | null | undefined, ordersOf: number, answers: Sends = counts): FunnelStep[] => {
    const ofDelivered = (value: number, whole = counts.delivered) => (whole ? t('ofDelivered', { percent: percent(value, whole) }) : undefined);
    const step = (key: 'sent' | 'delivered' | 'read'): FunnelStep => ({ key, name: ts(key), value: counts[key], kind: 'step' });
    return [
      step('sent'), step('delivered'), step('read'),
      ...(answers.sent > 0 || !counts.sent ? [{ key: 'replied', name: ts('replied'), value: counts.replied, kind: 'outcome' as const, of: ofDelivered(counts.replied, answers.delivered), whole: answers.sent }] : []),
      { key: 'clicked', name: ts('clicked'), value: counts.clicked, kind: 'outcome', of: ofDelivered(counts.clicked) },
      ...(orders === undefined ? [] : [{ key: 'ordered', name: t('ordered'), value: orders, kind: 'outcome' as const, of: orders === null ? undefined : ofDelivered(orders, ordersOf) }]),
      { key: 'failed', name: ts('failed'), value: counts.failed, kind: 'failed', of: counts.sent ? t('ofSent', { percent: percent(counts.failed, counts.sent) }) : undefined },
    ];
  };
}

function SalesLine({ total }: { total: CampaignSales }) {
  const t = useTranslations('Analytics.insights.campaigns');
  const format = useFormatter();
  const locale = useLocale();
  if (!total.orders) return <p className="text-sm text-muted-foreground">{t('salesNone')}</p>;
  const amount = format.list(total.revenue.map((r) => formatMoney(r.minor, r.currency, { locale })));
  return <p className="text-sm font-medium text-foreground tabular-nums">{t('salesLine', { amount, count: total.orders })}</p>;
}

export function CampaignsTab() {
  const t = useTranslations('Analytics.insights.campaigns');
  const tab = useTranslations('Analytics.insights.tabs.campaigns');
  const ts = useTranslations('Analytics.campaigns.stage');
  const tf = useTranslations('Analytics.kit.funnel');
  const format = useFormatter();
  const locale = useLocale();
  const delta = useDelta();
  const percent = usePercent();
  const funnelSteps = useFunnelSteps();
  const { accountRole } = useAuth();
  const { roleFor } = useAreaAccess();
  const { channel, channelQuery, rangeQuery, compare, setShown } = useAnalyticsFilters();
  const whatsappHidden = channel === 'instagram';
  const campaigns = useReport<CampaignsResponse>('campaigns', rangeQuery, !whatsappHidden, true);
  const automations = useReport<{ range: CampaignsResponse['range']; previousRange?: { startDay: string; endDay: string }; automations: AutomationStats; previousTotal: number }>('automations', channelQuery, true, true);
  const [flowId, setFlowId] = useState('');
  const flows = useReport<{ stats: FlowStats; flows: { id: string; name: string }[] }>('flows', `${rangeQuery}${rangeQuery ? '&' : ''}${reportQuery({ flow: flowId })}`, true, true);
  const [mode, setMode] = useState<'counts' | 'rates'>('counts');
  const [metric, setMetric] = useState<'runs' | 'ctr'>('runs');
  const [open, setOpen] = useState<Broadcast | null>(null);
  // Kept over a new period, and while Instagram is chosen, which has no campaign figures here.
  const [reports, setReports] = useState(false);
  if (campaigns.data && !!campaigns.data.reports !== reports) setReports(!reports);
  const shownRange = automations.data?.range, shownBefore = automations.data?.previousRange ?? null;
  useEffect(() => {
    if (shownRange) setShown({ range: shownRange, previousRange: shownBefore });
  }, [shownRange, shownBefore, setShown]);

  const n = (v: number) => format.number(v);
  const pct = (v: number | null, digits = 1) => (v == null ? '–' : `${format.number(v, { maximumFractionDigits: digits, minimumFractionDigits: digits })}%`);
  const change = (current: number | null, previous: number | null) => (compare ? delta(current, previous) : null);
  const f = whatsappHidden ? undefined : campaigns.data?.funnel, prev = campaigns.data?.previous;
  const tot = f?.totals;
  const a = automations.data?.automations;
  const has = Boolean(f && f.broadcasts.length);
  const repliedOf = (b: Broadcast) => (countsReplies(b) ? ratio(b.replied, b.delivered) : null);
  // Orders are closed to viewers (RLS), so their zeros would be wrong: nothing about sales is asked or shown.
  const canSeeProducts = accountRole ? hasMinRole(accountRole, 'agent') : false;
  const ids = canSeeProducts ? salesIds(f?.broadcasts ?? []) : [];
  const sales = useCampaignSales(ids);
  const total = sales && ids.length ? totalSales(sales, ids) : null;
  const covered = new Set(ids);
  const coveredSum = (key: 'sent' | 'delivered') => f?.broadcasts.reduce((sum, b) => sum + (covered.has(b.id) ? b[key] : 0), 0) ?? 0;
  // Orders are known for the newest campaigns only, so their share is out of those campaigns' sends.
  const steps = tot ? funnelSteps(tot, canSeeProducts ? total?.orders ?? null : undefined, coveredSum('delivered'), f?.answers).map((s) => (s.key === 'ordered' ? { ...s, whole: coveredSum('sent') } : s)) : [];

  const stats: Metric[] = [
    ...(whatsappHidden ? [] : [
      { key: 'broadcasts', label: t('stats.broadcasts'), value: f ? n(f.broadcasts.length) : '–', delta: f && prev ? change(f.broadcasts.length, prev.count) : null },
      { key: 'sent', label: t('stats.sent'), value: tot ? n(tot.sent) : '–', delta: tot && prev ? change(tot.sent, prev.totals.sent) : null },
      { key: 'delivered', label: t('stats.delivered'), value: tot && has ? pct(ratio(tot.delivered, tot.sent)) : '–', delta: tot && prev && has ? change(ratio(tot.delivered, tot.sent), ratio(prev.totals.delivered, prev.totals.sent)) : null },
      { key: 'read', label: t('stats.read'), value: tot && has ? pct(ratio(tot.read, tot.delivered), 0) : '–', delta: tot && prev && has ? change(ratio(tot.read, tot.delivered), ratio(prev.totals.read, prev.totals.delivered)) : null },
      { key: 'replied', label: t('stats.replied'), value: f && has ? pct(ratio(f.totals.replied, f.answers.delivered)) : '–',
        delta: f && prev && has ? change(ratio(f.totals.replied, f.answers.delivered), ratio(prev.totals.replied, prev.answers.delivered)) : null },
    ]),
    { key: 'runs', label: t('stats.runs'), value: a ? n(a.total) : '–', delta: a ? change(a.total, automations.data!.previousTotal) : null },
  ];

  const ranked = a ? (metric === 'runs' ? a.top : a.top.filter((x) => x.clickRate != null).sort((x, y) => (y.clickRate ?? 0) - (x.clickRate ?? 0))) : [];
  const kinds = a ? (['flow', 'rule', 'sequence'] as const).map((k, i) => ({
    key: k, name: t(`kinds.${k}`), color: [CHART_COLORS.primary, CHART_COLORS.secondary, CHART_COLORS.soft][i], value: a.byKind[k],
  })) : [];

  const columns: Column<Broadcast>[] = [
    {
      key: 'name', label: t('cols.broadcast'), sort: (b) => b.name.toLowerCase(),
      cell: (b) => (
        <button type="button" onClick={(e) => { e.stopPropagation(); setOpen(b); }} aria-label={t('openBroadcast', { name: b.name })}
          className="flex max-w-56 min-w-0 flex-col rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11 max-sm:max-w-full">
          <strong className="max-w-full truncate font-semibold">{b.name}</strong>
          <small className="max-w-full truncate text-xs text-muted-foreground">{b.templateName}</small>
        </button>
      ),
    },
    { key: 'at', label: t('cols.sentOn'), sort: (b) => b.at ?? '', cell: (b) => (b.at ? format.dateTime(new Date(b.at), { day: 'numeric', month: 'short' }) : '–') },
    { key: 'sent', label: ts('sent'), numeric: true, sort: (b) => b.sent, cell: (b) => n(b.sent) },
    { key: 'delivered', label: ts('delivered'), numeric: true, sort: (b) => ratio(b.delivered, b.sent) ?? -1, cell: (b) => pct(ratio(b.delivered, b.sent)) },
    { key: 'read', label: ts('read'), numeric: true, sort: (b) => ratio(b.read, b.delivered) ?? -1, cell: (b) => pct(ratio(b.read, b.delivered), 0) },
    { key: 'replied', label: ts('replied'), numeric: true, sort: (b) => repliedOf(b) ?? -1, cell: (b) => pct(repliedOf(b)) },
    ...(canSeeProducts ? [{ key: 'orders', label: t('cols.orders'), numeric: true, sort: (b) => sales?.[b.id]?.orders ?? -1, cell: (b) => (sales?.[b.id] ? n(sales[b.id].orders) : '–') },
    {
      // Sorted by the largest currency's amount.
      key: 'revenue', label: t('cols.revenue'), numeric: true, sort: (b) => (sales?.[b.id] ? sales[b.id].revenue[0]?.minor ?? 0 : -1),
      cell: (b) => {
        const revenue = sales?.[b.id]?.revenue;
        if (!revenue) return '–';
        if (!revenue.length) return n(0);
        return `${formatMoney(revenue[0].minor, revenue[0].currency, { locale })}${revenue.length > 1 ? ` ${t('moreCurrencies', { count: revenue.length - 1 })}` : ''}`;
      },
    }] satisfies Column<Broadcast>[] : []),
  ];
  const exportBroadcasts = () => f && downloadCsv(`${t('fileName')} ${campaigns.data?.range.startDay ?? ''} ${campaigns.data?.range.endDay ?? ''}`,
    [t('cols.broadcast'), t('cols.template'), t('cols.sentOn'), ...STEPS.map((k) => ts(k))],
    f.broadcasts.map((b) => [b.name, b.templateName, b.at ? b.at.slice(0, 10) : '', ...STEPS.map((k) => (k === 'replied' && !countsReplies(b) ? '' : b[k]))]));
  // Meta spend is billing-class: owners and admins (the API and the table's RLS enforce it too).
  const canSeeCosts = accountRole ? hasMinRole(accountRole, 'admin') : false;

  return (
    <div className="space-y-7" data-support-area="analytics.campaigns">
      <div className="space-y-2">
        <MetricStrip items={stats} label={tab('title')}
          loading={automations.loading || (!whatsappHidden && campaigns.loading)}
          refreshing={automations.refreshing || campaigns.refreshing}
          error={automations.error || (!whatsappHidden && campaigns.error)}
          onRetry={() => { if (automations.error) automations.retry(); if (campaigns.error) campaigns.retry(); }} />
        {whatsappHidden && <p className="px-1 text-xs text-muted-foreground">{t('whatsappOnly')}</p>}
      </div>
      <PageGrid>
        {!whatsappHidden && (
          <Block picture title={t('funnelHero')} sub={t('funnelSub', { count: f?.broadcasts.length ?? 0 })} height="h-96"
            loading={campaigns.loading} refreshing={campaigns.refreshing} error={campaigns.error} onRetry={campaigns.retry}
            tools={<MiniToggle label={t('funnelMode')} value={mode} onChange={setMode} options={[['counts', t('counts')], ['rates', t('rates')]]} />}
            table={has && tot ? (
              <DataTable caption={t('funnelHero')} columns={[tf('step'), tf('count'), tf('share')]}
                rows={steps.map((s) => [s.name, s.value == null ? '–' : n(s.value), s.value == null ? '–' : percent(s.value, s.whole ?? tot.sent)])} />
            ) : undefined}>
            {has ? (
              <div className="space-y-4">
                <FunnelSteps label={t('funnelHero')} steps={steps} format={n} mode={mode} />
                <div className="space-y-1">
                  {total && <SalesLine total={total} />}
                  {canSeeProducts && f!.broadcasts.length > SALES_LIMIT && <p className="text-xs text-muted-foreground">{t('salesCap')}</p>}
                </div>
              </div>
            ) : (
              <Empty title={t('noBroadcasts')} text={t('noBroadcastsHint')}
                action={<Link href={channelPath('whatsapp', 'broadcasts')} className={buttonVariants({ size: 'sm', variant: 'outline' })}>{t('openCampaigns')}</Link>} />
            )}
          </Block>
        )}
        <Block picture span={7} title={t('topTitle')} sub={metric === 'runs' ? t('topSubRuns') : t('topSubCtr')} height="h-56"
          loading={automations.loading} refreshing={automations.refreshing} error={automations.error} onRetry={automations.retry}
          tools={<MiniToggle label={t('topMode')} value={metric} onChange={setMetric} options={[['runs', t('runs')], ['ctr', t('clickRate')]]} />}>
          {ranked.length ? (
            <BarList wideNames label={t('topTitle')} max={metric === 'runs' ? undefined : 100} rows={ranked.slice(0, 10).map((x) => ({
              key: `${x.kind}-${x.id}`, name: x.name, value: metric === 'runs' ? x.runs : x.clickRate ?? 0,
              text: metric === 'runs' ? n(x.runs) : `${x.clickRate}%`, href: automationHref(x),
              action: t('openAutomation', { name: x.name }),
              lead: <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">{t(`kinds.${x.kind}One`)}</span>,
            }))} />
          ) : <Empty title={t('noAutomations')} text={metric === 'runs' ? t('noAutomationsHint') : t('noClicksHint')} />}
        </Block>
        <Block picture span={5} title={t('kindsTitle')} sub={t('kindsSub')} height="h-40"
          loading={automations.loading} refreshing={automations.refreshing} error={automations.error} onRetry={automations.retry}>
          <ShareBar label={t('kindsTitle')} parts={kinds} format={n} />
        </Block>
        {!whatsappHidden && (
          <Block flush title={t('tableTitle')} sub={t('tableSub')}
            loading={campaigns.loading} refreshing={campaigns.refreshing} error={campaigns.error} onRetry={campaigns.retry}
            tools={has ? <Button size="sm" variant="outline" onClick={exportBroadcasts}><Download aria-hidden />{t('exportCsv')}</Button> : undefined}>
            {has ? (
              <SortableTable caption={t('tableTitle')} columns={columns} rows={f!.broadcasts} rowKey={(b) => b.id} initial={{ key: 'at', dir: -1 }} onRow={setOpen} />
            ) : <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t('nothingSent')}</p>}
          </Block>
        )}
        {!whatsappHidden && canSeeCosts && <MessageCostsCard query={rangeQuery} />}
        <FlowDropOff stats={flows.data?.stats ?? null} flows={flows.data?.flows ?? []} flowId={flowId} onFlowChange={setFlowId}
          loading={flows.loading} refreshing={flows.refreshing} error={flows.error} onRetry={flows.retry} />
        {!whatsappHidden && <CompareSection query={rangeQuery} campaigns={f?.broadcasts ?? []} showProducts={canSeeProducts} />}
        {reports && roleFor('contacts') !== null && <MessagesByTag query={channelQuery} />}
      </PageGrid>
      {open && <BroadcastDialog broadcast={open} withVersions={reports} sales={canSeeProducts ? sales?.[open.id] ?? null : undefined} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** `sales` is null outside the newest 50 campaigns and until they load, undefined for a member who cannot read orders. */
function BroadcastDialog({ broadcast: b, sales, withVersions, onClose }: {
  broadcast: Broadcast; sales: CampaignSales | null | undefined; /** The download asks for the A/B versions. */ withVersions: boolean; onClose: () => void;
}) {
  const answered = countsReplies(b);
  const t = useTranslations('Analytics.insights.campaigns');
  const ts = useTranslations('Analytics.campaigns.stage');
  const format = useFormatter();
  const funnelSteps = useFunnelSteps();
  const n = (v: number) => format.number(v);
  const pct = (v: number | null, digits = 1) => (v == null ? '–' : `${format.number(v, { maximumFractionDigits: digits, minimumFractionDigits: digits })}%`);
  const tAb = useTranslations('Campaigns.abTest');
  const tr = useTranslations('Analytics.campaignReports');
  const [saving, setSaving] = useState(false);
  const lines = (counts: FunnelCounts) => STEPS.filter((k) => answered || k !== 'replied').map((k) => [ts(k), counts[k], ratio(counts[k], counts.sent) == null ? '' : `${(ratio(counts[k], counts.sent) as number).toFixed(1)}%`]);
  const header = [t('cols.step'), t('cols.people'), t('cols.shareOfSent')];
  const exportOne = async () => {
    if (!withVersions) return void downloadCsv(b.name, header, lines(b));
    setSaving(true);
    try {
      // The campaign's lines come from the same answer as the versions', so these add up to them.
      const response = await authFetch(`/api/analytics/campaigns?broadcast=${b.id}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('export');
      const { funnel } = (await response.json()) as { funnel: CampaignFunnel };
      if (!funnel.versions) return void downloadCsv(b.name, header, lines(funnel.broadcasts[0] ?? b));
      const name = (v: { position: number | null; templateName: string | null }) =>
        (v.position === null ? tr('noVersion') : `${tAb('versionLabel', { label: String.fromCharCode(65 + v.position) })} (${v.templateName})`);
      downloadCsv(b.name, [...header, tAb('version')], [...lines(funnel.totals).map((line) => [...line, '']), ...funnel.versions.flatMap((v) => lines(v).map((line) => [...line, name(v)]))]);
    } catch {
      downloadCsv(b.name, header, lines(b));
      toast.warning(tr('versionsFailed'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{b.name}</DialogTitle>
          <DialogDescription>
            {b.templateName}{b.at ? ` · ${t('sentOn', { date: format.dateTime(new Date(b.at), { dateStyle: 'medium' }) })}` : ''}
          </DialogDescription>
        </DialogHeader>
        <MetricStrip bare items={[
          { key: 'sent', label: ts('sent'), value: n(b.sent) },
          { key: 'delivered', label: ts('delivered'), value: pct(ratio(b.delivered, b.sent)) },
          { key: 'read', label: ts('read'), value: pct(ratio(b.read, b.delivered), 0) },
          ...(answered ? [{ key: 'replied', label: ts('replied'), value: pct(ratio(b.replied, b.delivered)) }] : []),
        ]} />
        <FunnelSteps label={t('funnelHero')} steps={funnelSteps(b, sales === undefined ? undefined : sales?.orders ?? null, b.delivered, answered ? undefined : { sent: 0, delivered: 0 })} format={n} compact />
        {sales && <SalesLine total={sales} />}
        <DialogFooter>
          <Button variant="outline" onClick={exportOne} disabled={saving}><Download aria-hidden />{t('exportCsv')}</Button>
          <Link href={channelPath('whatsapp', 'broadcasts')} className={buttonVariants()}>{t('openCampaigns')}</Link>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
