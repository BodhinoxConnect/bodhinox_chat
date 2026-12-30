'use client';

/**
 * Analytics > Spend (backlog 321, behind WHATSAPP_SPEND_REPORT_ENABLED; owners and admins): what Meta reports the period's WhatsApp
 * messages cost, by month, country, category and number. Meta calls these amounts approximate, so the page never calls them an invoice,
 * and an amount Meta left out reads "Not known", never zero. Currencies are separate lines. Beside it, never added: the estimate of
 * campaigns before sending, and AI credits. Countries and numbers download as one line per day, in two files, because they are the same
 * messages twice.
 */

import { useEffect, useState } from 'react';
import { Download, ExternalLink } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { formatMajor, useCountryName } from '@/components/broadcasts/campaign-cost';
import { useReport } from '@/components/analytics/shared';
import { Button, buttonVariants } from '@/components/ui/button';
import type { SpendDetail, SpendDetailRow, SpendFigures, SpendReport } from '@/lib/analytics/whatsapp-spend';
import { authFetch } from '@/lib/auth/client';
import { Block, PageGrid } from '../kit/block';
import { MetricStrip, type Metric } from '../kit/metric-strip';
import { useAnalyticsFilters } from './context';
import { downloadCsv } from './csv';
import { useCostCategoryName } from './message-costs-card';
import { Empty, SortableTable, type Column } from './parts';
import { useGapNotes } from './use-gap-notes';

interface SpendResponse {
  range: { preset?: string; startDay: string; endDay: string; days: number; timezone: string };
  spend: SpendReport;
}

/** Dates named in a note before it ends with "…". */
const NAMED_DAYS = 5;

export function SpendTab() {
  const t = useTranslations('Analytics.spend');
  const gapNotes = useGapNotes();
  const tc = useTranslations('Analytics.messageCosts');
  const tn = useTranslations('Analytics.numbers');
  const tt = useTranslations('Analytics.insights.team');
  const format = useFormatter();
  const locale = useLocale();
  const countryName = useCountryName();
  const categoryName = useCostCategoryName();
  const { rangeQuery, setShown } = useAnalyticsFilters();
  const report = useReport<SpendResponse>('spend', rangeQuery, true, true);
  const [downloading, setDownloading] = useState(false);
  const range = report.data?.range;
  useEffect(() => {
    if (range) setShown({ range, previousRange: null });
  }, [range, setShown]);

  if (report.status === 403) return <div data-support-area="analytics.spend"><Block title={t('cost')}><Empty title={t('noAccess')} /></Block></div>;

  const s = report.data?.spend;
  const state = { loading: report.loading, refreshing: report.refreshing, error: report.error, onRetry: report.retry };
  const n = (v: number) => format.number(v);
  const day = (d: string) => format.dateTime(new Date(`${d}T00:00:00Z`), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const monthName = (m: string) => format.dateTime(new Date(`${m}-01T00:00:00Z`), { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const named = (days: string[]) => `${days.slice(0, NAMED_DAYS).map(day).join(', ')}${days.length > NAMED_DAYS ? ' …' : ''}`;
  const amount = (r: SpendFigures) => (r.cost !== null && r.currency ? formatMajor(r.cost, r.currency, locale) : r.billable > 0 ? t('notKnown') : '–');
  const missing = (r: SpendFigures) => (r.cost !== null && r.unpriced > 0 ? t('unpriced', { count: r.unpriced }) : undefined);

  const totals = s?.totals ?? [];
  const sum = (key: 'billable' | 'free') => totals.reduce((v, r) => v + r[key], 0);
  const stats: Metric[] = [
    ...(totals.length ? totals : [null]).map((r): Metric => ({ key: `cost-${r?.currency ?? ''}`, label: t('cost'), value: r ? amount(r) : '–', note: r ? missing(r) : undefined })),
    { key: 'charged', label: t('charged'), value: s && totals.length ? n(sum('billable')) : '–' },
    { key: 'free', label: t('free'), value: s && totals.length ? n(sum('free')) : '–' },
  ];

  // Amounts of different currencies are never compared: a sort keeps each currency together.
  const currencies = totals.map((r) => r.currency);
  const byAmount = (r: SpendFigures) => currencies.indexOf(r.currency) * -1e12 + (r.cost ?? -1);
  const figureColumns = <R extends SpendFigures>(): Column<R>[] => [
    { key: 'charged', label: t('charged'), numeric: true, sort: (r) => r.billable, cell: (r) => n(r.billable) },
    { key: 'free', label: t('free'), numeric: true, sort: (r) => r.free, cell: (r) => n(r.free) },
    {
      key: 'cost', label: t('cost'), numeric: true, sort: byAmount,
      cell: (r) => <span className="block text-end">{amount(r)}{missing(r) && <span className="block text-xs text-muted-foreground">{missing(r)}</span>}</span>,
    },
  ];
  type Month = SpendReport['months'][number];
  type Country = SpendReport['countries'][number];
  type Category = SpendReport['categories'][number];
  type Line = SpendReport['numbers'][number] & { name: string };
  const monthColumns: Column<Month>[] = [
    {
      key: 'month', label: t('month'), sort: (r) => r.month,
      cell: (r) => <>{monthName(r.month)}{r.incomplete && <span className="ms-2 text-xs font-medium text-muted-foreground">{t('incomplete')}</span>}</>,
    },
    ...figureColumns<Month>(),
  ];
  const countryColumns: Column<Country>[] = [
    { key: 'country', label: t('country'), sort: (r) => countryName(r.country), cell: (r) => countryName(r.country) }, ...figureColumns<Country>()];
  const categoryColumns: Column<Category>[] = [
    { key: 'category', label: tc('category'), sort: (r) => categoryName(r.category), cell: (r) => categoryName(r.category) }, ...figureColumns<Category>()];
  // A number without a name keeps the same fallback in the table and in the file.
  const order = [...new Set((s?.numbers ?? []).flatMap((r) => (r.id ? [r.id] : [])))];
  const numberName = (id: string | null, label: string | null) => (id === null ? t('noNumber') : label || tn('fallback', { n: order.indexOf(id) + 1 }));
  const lines: Line[] = (s?.numbers ?? []).map((r) => ({ ...r, name: numberName(r.id, r.label) }));
  const numberColumns: Column<Line>[] = [{ key: 'number', label: t('number'), sort: (r) => r.name.toLowerCase(), cell: (r) => r.name }, ...figureColumns<Line>()];

  const download = async (detail: SpendDetail) => {
    setDownloading(true);
    try {
      const response = await authFetch(`/api/analytics/spend?${rangeQuery}&detail=${detail}`, { cache: 'no-store' });
      const body = (await response.json().catch(() => null)) as { rows?: SpendDetailRow[]; code?: string } | null;
      if (!response.ok || !body?.rows) {
        toast.error(t(body?.code === 'range_too_long' ? 'tooLong' : 'downloadFailed'));
        return;
      }
      const byCountry = detail === 'countries';
      downloadCsv(`whatsapp spend ${detail} ${range?.startDay ?? ''} ${range?.endDay ?? ''}`,
        [t('day'), byCountry ? t('country') : t('number'), tc('category'), t('type'), t('messages'), t('cost'), t('currency'), t('incomplete')],
        body.rows.map((r) => [r.day, byCountry ? countryName(r.key ?? 'ZZ') : numberName(r.key, r.label), categoryName(r.category),
          t(r.pricingType === 'regular' ? 'typeCharged' : 'typeFree'), r.volume,
          r.cost ?? (r.pricingType === 'regular' ? t('notKnown') : ''), r.currency ?? '', r.complete ? '' : t('incomplete')]));
    } catch {
      toast.error(t('downloadFailed'));
    } finally {
      setDownloading(false);
    }
  };
  const csvButton = (detail: SpendDetail, on: boolean) => (
    <Button size="sm" variant="outline" className="pointer-coarse:min-h-11 aria-disabled:opacity-50" disabled={!on}
      // Not `disabled` while a file is made: that would take the keyboard focus away.
      aria-disabled={downloading || undefined} onClick={() => { if (!downloading) void download(detail); }}>
      <Download aria-hidden />{tt('exportCsv')}
    </Button>
  );

  // A day whose figures are incomplete is named once, not again for its split.
  const splitOnly = s ? s.numbersIncompleteDays.filter((day) => !s.incompleteDays.includes(day)) : [];
  const notes = s ? [
    s.noAmounts && t('partner'),
    ...gapNotes(s.gaps),
    s.incompleteDays.length > 0 && t('cutOff', { days: named(s.incompleteDays) }),
    splitOnly.length > 0 && t('numbersCutOff', { days: named(splitOnly) }),
    s.numbersUnreadDays > 0 && t('numbersUnread', { count: s.numbersUnreadDays }),
    s.ownNumbersOnly && t('ownNumbers'),
  ].filter((note): note is string => Boolean(note)) : [];
  const credits = s?.aiCredits && (s.aiCredits.months.length > 0 || s.aiCredits.packs.length > 0) ? s.aiCredits : null;
  const nothing = <Empty title={t('empty')} text={t('emptyHint')} />;

  return (
    <div className="space-y-7" data-support-area="analytics.spend">
      <div className="space-y-3">
        <MetricStrip items={stats} loading={report.loading} refreshing={report.refreshing} footer={(
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <p className="min-w-0 flex-1 basis-56">
              <strong className="font-medium text-foreground">{t('approximate')}</strong>{' '}
              {s?.lastReadAt && t('lastRead', { time: format.dateTime(new Date(s.lastReadAt), { dateStyle: 'medium', timeStyle: 'short' }) })}
            </p>
            <a href={s?.billingUrl ?? 'https://business.facebook.com/latest/billing_hub/'} target="_blank" rel="noopener noreferrer"
              className={buttonVariants({ size: 'sm', variant: 'outline', className: 'pointer-coarse:min-h-11' })}>
              {tc('billingLink')}<ExternalLink aria-hidden />
            </a>
          </div>
        )} />
        {notes.length > 0 && (
          <ul className="space-y-1 px-1 text-[13px] text-muted-foreground">
            {notes.map((note) => <li key={note}>{note}</li>)}
          </ul>
        )}
      </div>
      <PageGrid>
        <Block title={t('monthsTitle')} flush={!!s?.months.length} height="h-40" {...state}>
          {s?.months.length ? <SortableTable caption={t('monthsTitle')} columns={monthColumns} rows={s.months} rowKey={(r) => `${r.month}-${r.currency ?? ''}`}
            initial={{ key: 'month', dir: -1 }} /> : nothing}
        </Block>
        <Block title={t('numbersTitle')} sub={t('numbersSub')} flush={lines.length > 0} height="h-40" {...state} tools={csvButton('numbers', lines.length > 0)}>
          {lines.length ? <SortableTable caption={t('numbersTitle')} columns={numberColumns} rows={lines} rowKey={(r) => `${r.id ?? 'none'}-${r.currency ?? ''}`}
            initial={{ key: 'cost', dir: -1 }} /> : nothing}
        </Block>
        <Block title={t('countriesTitle')} flush={!!s?.countries.length} height="h-48" {...state} tools={csvButton('countries', !!s?.countries.length)}>
          {s?.countries.length ? <SortableTable caption={t('countriesTitle')} columns={countryColumns} rows={s.countries} rowKey={(r) => `${r.country}-${r.currency ?? ''}`}
            initial={{ key: 'cost', dir: -1 }} /> : nothing}
        </Block>
        <Block title={t('categoriesTitle')} flush={!!s?.categories.length} height="h-48" {...state}>
          {s?.categories.length ? <SortableTable caption={t('categoriesTitle')} columns={categoryColumns} rows={s.categories}
            rowKey={(r) => `${r.category}-${r.currency ?? ''}`} initial={{ key: 'cost', dir: -1 }} /> : nothing}
        </Block>
        {!!s?.estimate.length && (
          <Block title={t('estimateTitle')} sub={t('estimateSub')} flush span={credits ? 6 : 12} refreshing={report.refreshing}>
            <SortableTable caption={t('estimateTitle')} rows={s.estimate} rowKey={(r) => r.month} initial={{ key: 'month', dir: -1 }} columns={[
              { key: 'month', label: t('month'), sort: (r) => r.month, cell: (r) => monthName(r.month) },
              { key: 'messages', label: t('messages'), numeric: true, sort: (r) => r.messages, cell: (r) => n(r.messages) },
              {
                key: 'estimate', label: t('estimate'), numeric: true, sort: (r) => r.amountMinor ?? -1,
                cell: (r) => (
                  <span className="block text-end">
                    {r.amountMinor === null ? t('notKnown') : formatMajor(r.amountMinor / 100, r.currency, locale)}
                    {r.unpriced > 0 && <span className="block text-xs text-muted-foreground">{t('noListPrice', { count: r.unpriced })}</span>}
                  </span>
                ),
              },
            ]} />
          </Block>
        )}
        {s && credits && (
          <Block title={t('aiTitle')} sub={t('aiSub')} span={s.estimate.length ? 6 : 12} refreshing={report.refreshing}>
            <dl className="space-y-2 text-sm">
              {credits.months.map((m) => (
                <div key={m.month} className="flex flex-wrap justify-between gap-x-4">
                  <dt className="text-muted-foreground">{t('aiUsed', { month: monthName(m.month) })}</dt>
                  <dd className="tabular-nums">{n(m.credits)}</dd>
                </div>
              ))}
              {credits.packs.map((p) => (
                <div key={p.id} className="flex flex-wrap justify-between gap-x-4">
                  <dt className="text-muted-foreground">{t('aiPack', { date: day(p.boughtAt.slice(0, 10)) })}</dt>
                  <dd className="tabular-nums">{p.left === null ? n(p.credits) : t('aiLeft', { left: n(p.left), credits: n(p.credits) })}</dd>
                </div>
              ))}
            </dl>
          </Block>
        )}
      </PageGrid>
      <p className="text-xs text-muted-foreground">{t('footnote')}</p>
    </div>
  );
}
