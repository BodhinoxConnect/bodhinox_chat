'use client';

// v2.4-h: Instagram › Insights › Account (behind IG_INSIGHTS_ENABLED; the page shows the Account control only when
// GET /api/instagram/status says accountInsightsEnabled). Growth (followers now, the change over the range, new
// followers per day), reach per day, and the audience by age, gender and city, for one Instagram account, from
// GET /api/analytics/instagram-account (the daily job's stored figures; counts only). Meta shows follower figures
// and the audience from 100 followers, and its figures can be up to 2 days late: the panels say so.

import { useFormatter, useTranslations } from 'next-intl';
import { BarChart3 } from 'lucide-react';

import type { RangeValue } from '@/components/analytics/range-picker';
import { rangeParams } from '@/components/analytics/range-picker';
import { ChartWithTable, DataTable, Panel, ReportState, reportQuery, useReport } from '@/components/analytics/shared';
import { BarChart } from '@/components/tremor/bar-chart';
import { EmptyState } from '@/components/ui/empty-state';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { AccountInsightsReport, AudienceEntry } from '@/lib/instagram/account-insights-report';

export type InsightsView = 'automations' | 'account';

/** The Account view is shown (and By post / By flow hidden) only with the switch on and Account chosen. */
export function accountViewActive(enabled: boolean, view: InsightsView): boolean {
  return enabled && view === 'account';
}

/** The Automations / Account control; nothing while the switch is off. */
export function InsightsViewControl({ enabled, value, onChange }: {
  enabled: boolean; value: InsightsView; onChange: (view: InsightsView) => void;
}) {
  const t = useTranslations('Instagram.insights.account');
  if (!enabled) return null;
  return (
    <SegmentedControl aria-label={t('viewLabel')} value={value} onValueChange={onChange}
      options={[{ value: 'automations', label: t('viewAutomations') }, { value: 'account', label: t('viewAccount') }]} />
  );
}

/** Loads and shows the account report for the range and account. */
export function AccountInsightsPanel({ range, account }: { range: RangeValue; account: string | null }) {
  const report = useReport<AccountInsightsReport>('instagram-account', reportQuery({ ...rangeParams(range), account }));
  return <AccountInsightsView data={report.data} loading={report.loading} error={report.error} onRetry={report.retry} />;
}

type Notice = 'noData' | 'smallAccount' | 'noPermission' | 'noAccess';

/** The explicit empty state for the whole view, or null when there are figures to show. */
export function accountNotice(data: AccountInsightsReport | null): Notice | null {
  if (!data) return null;
  if (data.status === 'no_permission') return 'noPermission';
  if (data.status === 'no_access') return 'noAccess';
  if (data.status === 'none' || !data.account) return 'noData';
  return null;
}

export function AccountInsightsView({ data, loading, error, onRetry }: {
  data: AccountInsightsReport | null; loading: boolean; error: boolean; onRetry: () => void;
}) {
  const t = useTranslations('Instagram.insights.account');
  const notice = accountNotice(data);
  if (notice) {
    return (
      <Panel title={t('growth')}>
        <EmptyState icon={BarChart3} {...(notice === 'noAccess' ? { title: t(notice) } : { title: t(`${notice}.title`), body: t(`${notice}.body`) })} className="h-full min-h-40" />
      </Panel>
    );
  }
  const state = { loading, error, onRetry };
  return (
    <>
      {data?.smallAccount && (
        <p role="status" className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
          {t('smallAccount.body')}
        </p>
      )}
      <GrowthPanel data={data} {...state} />
      <ReachPanel data={data} {...state} />
      <AudiencePanel data={data} {...state} />
    </>
  );
}

type PanelProps = { data: AccountInsightsReport | null; loading: boolean; error: boolean; onRetry: () => void };

function GrowthPanel({ data, loading, error, onRetry }: PanelProps) {
  const t = useTranslations('Instagram.insights.account');
  const format = useFormatter();
  const series = data?.series ?? [];
  const label = t('newFollowers');
  const count = (value: number | null | undefined) => (value == null ? '–' : format.number(value));
  const change = data?.followersChange;
  return (
    <Panel title={t('growth')} description={t('followersHelp')}>
      <ReportState loading={loading} error={error} onRetry={onRetry}>
        <div className="space-y-5">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {([
              [t('followersNow'), count(data?.followersNow)],
              [t('followersChange'), change == null ? '–' : `${change > 0 ? '+' : ''}${format.number(change)}`],
            ] as const).map(([name, value]) => (
              <div key={name} className="rounded-lg border border-border p-3">
                <dt className="text-xs text-muted-foreground">{name}</dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums text-foreground">{value}</dd>
              </div>
            ))}
          </dl>
          <ChartWithTable
            label={label}
            chart={<BarChart className="h-48" data={series.map((point) => ({ day: point.day.slice(5), [label]: point.newFollowers ?? 0 }))}
              index="day" categories={[label]} colors={['emerald']} showLegend={false}
              valueFormatter={(value: number) => format.number(value)} allowDecimals={false} />}
            columns={[t('day'), label, t('followersNow')]}
            rows={series.map((point) => [point.day, count(point.newFollowers), count(point.followersTotal)])}
          />
        </div>
      </ReportState>
    </Panel>
  );
}

function ReachPanel({ data, loading, error, onRetry }: PanelProps) {
  const t = useTranslations('Instagram.insights.account');
  const format = useFormatter();
  const series = data?.series ?? [];
  const label = t('reach');
  return (
    <Panel title={label} description={t('reachHelp')}>
      <ReportState loading={loading} error={error} onRetry={onRetry} empty={series.every((point) => point.reach == null)}>
        <ChartWithTable
          label={label}
          chart={<BarChart className="h-48" data={series.map((point) => ({ day: point.day.slice(5), [label]: point.reach ?? 0 }))}
            index="day" categories={[label]} colors={['blue']} showLegend={false}
            valueFormatter={(value: number) => format.number(value)} allowDecimals={false} />}
          columns={[t('day'), label]}
          rows={series.map((point) => [point.day, point.reach == null ? '–' : format.number(point.reach)])}
        />
      </ReportState>
    </Panel>
  );
}

function AudiencePanel({ data, loading, error, onRetry }: PanelProps) {
  const t = useTranslations('Instagram.insights.account');
  const format = useFormatter();
  const audience = data?.audience ?? null;
  const gender = (key: string) => (key === 'F' ? t('genderF') : key === 'M' ? t('genderM') : key === 'U' ? t('genderU') : key);
  const table = (caption: string, entries: AudienceEntry[], name: (key: string) => string = (key) => key) => (
    <DataTable caption={caption} captionHidden={false} columns={[caption, t('followers'), t('share')]}
      rows={entries.map((entry) => [name(entry.key), format.number(entry.value), `${format.number(entry.share)}%`])} />
  );
  return (
    <Panel title={t('audience')} description={t('audienceHelp')}>
      <ReportState loading={loading} error={error} onRetry={onRetry}>
        {audience ? (
          <div className="grid gap-4 md:grid-cols-3">
            {table(t('age'), audience.age)}
            {table(t('gender'), audience.gender, gender)}
            {table(t('city'), audience.city)}
          </div>
        ) : (
          <EmptyState icon={BarChart3} title={t('smallAccount.title')} body={t('smallAccount.body')} className="h-full min-h-40" />
        )}
      </ReportState>
    </Panel>
  );
}
