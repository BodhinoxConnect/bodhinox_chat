'use client';

// Workspace › Usage: meters of used against the effective limit (GET .../entitlements; unlimited
// shows the count only), the stored monthly counters (from the workspace detail), and activity
// sums over 7, 30 or 90 days with messages in and out per day (GET .../activity). Counts only.

import { useState } from 'react';
import { useFormatter, useTranslations, type DateTimeFormatOptions } from 'next-intl';
import { ChartWithTable } from '@/components/analytics/shared';
import { usedPercent } from '@/components/settings/billing/usage-meters';
import { BarChart } from '@/components/tremor/bar-chart';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { PlatformEntitlements, PlatformTenantActivity } from '@/types/platform';
import { usePlatformData } from '../../../_components/platform-api';
import { CardSkeleton, ConsoleError, ConsoleSection, keyLabel, StatsSkeleton } from '../../../_components/console-ui';
import { ACTIVITY_DAYS } from '../../../_components/console-model';
import { useLimitText } from '../../../_components/limit-text';

export function UsageTab({ accountId, stored }: { accountId: string; stored: Record<string, number> }) {
  const tt = useTranslations('Platform.tenant');
  const format = useFormatter();
  const counters = Object.entries(stored);
  return (
    <div className="flex flex-col gap-4" data-testid="workspace-usage-tab">
      <Meters accountId={accountId} />
      <Activity accountId={accountId} />
      <ConsoleSection title={tt('usage')}>
        {counters.length === 0 ? <p className="text-callout text-muted-foreground">{tt('noUsage')}</p> : (
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {counters.map(([metric, value]) => (
              <div key={metric} className="bg-card-2 rounded-control px-3 py-2.5">
                <dt className="text-footnote text-muted-foreground truncate" title={metric}>{keyLabel(metric)}</dt>
                <dd className="text-foreground mt-0.5 text-lg font-semibold tabular-nums">{format.number(Number(value))}</dd>
              </div>
            ))}
          </dl>
        )}
      </ConsoleSection>
    </div>
  );
}

function Meters({ accountId }: { accountId: string }) {
  const t = useTranslations('Platform.workspace.usage');
  const text = useLimitText();
  const { data: view, error, retry } = usePlatformData<PlatformEntitlements>(`/api/platform/tenants/${encodeURIComponent(accountId)}/entitlements`);

  if (error) return <ConsoleError message={t('metersFailed')} onRetry={retry} />;
  if (!view) return <CardSkeleton count={1} lines={6} />;
  const counted = view.limits.filter((l) => l.used !== null);
  return (
    <ConsoleSection title={t('metersTitle')} description={t('metersHelp')} testId="workspace-meters">
      {counted.length === 0 ? <p className="text-callout text-muted-foreground">{t('noMeters')}</p> : (
        <ul className="grid gap-x-8 gap-y-4 md:grid-cols-2">
          {counted.map((l) => {
            const used = l.used as number;
            const pct = usedPercent(used, l.effective);
            return (
              <li key={l.key} className="flex flex-col gap-1" data-testid={`meter-${l.key}`}>
                <div className="flex justify-between gap-3 text-sm">
                  <span className="text-foreground min-w-0">{text.label(l.key)}</span>
                  <span className="text-muted-foreground shrink-0 tabular-nums">
                    {l.effective === null ? t('usedUnlimited', { used: text.amount(l.key, used) }) : `${text.amount(l.key, used)} / ${text.amount(l.key, l.effective)}`}
                  </span>
                </div>
                {l.effective !== null && (
                  <div className="bg-muted h-1.5 rounded-full" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={text.label(l.key)}>
                    <div className={`h-1.5 rounded-full ${pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-primary'}`} style={{ width: `${pct}%` }} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </ConsoleSection>
  );
}

function Activity({ accountId }: { accountId: string }) {
  const t = useTranslations('Platform.workspace.usage');
  const format = useFormatter();
  const [days, setDays] = useState<(typeof ACTIVITY_DAYS)[number]>(30);
  // A YYYY-MM-DD day in the reader's language (read at local noon so no time zone shifts the date).
  const dayLabel = (day: string, options: DateTimeFormatOptions) => format.dateTime(new Date(`${day}T12:00:00`), options);
  const result = usePlatformData<{ activity: PlatformTenantActivity }>(`/api/platform/tenants/${encodeURIComponent(accountId)}/activity?days=${days}`);
  const data = result.data?.activity ?? null;

  const inLabel = t('messagesIn');
  const outLabel = t('messagesOut');
  const totals = data ? ([
    ['messagesIn', data.messagesIn], ['messagesOut', data.messagesOut],
    ['conversationsOpened', data.conversationsOpened], ['conversationsResolved', data.conversationsResolved],
    ['aiReplies', data.aiReplies], ['aiHandoffs', data.aiHandoffs], ['paidOrders', data.paidOrders], ['bookings', data.bookings],
  ] as const) : [];
  const channels = data ? Object.entries(data.messagesByChannel) : [];
  return (
    <ConsoleSection title={t('activityTitle')} testId="workspace-activity"
      description={data ? t('range', { from: format.dateTime(new Date(`${data.from}T00:00:00`), { dateStyle: 'medium' }), to: format.dateTime(new Date(`${data.to}T00:00:00`), { dateStyle: 'medium' }) }) : undefined}
      action={(
        <SegmentedControl<string> size="sm" aria-label={t('period')} value={String(days)} onValueChange={(v) => setDays(Number(v) as (typeof ACTIVITY_DAYS)[number])}
          options={ACTIVITY_DAYS.map((d) => ({ value: String(d), label: t('days', { count: d }) }))} />
      )}>
      {result.error ? <ConsoleError message={t('activityFailed')} onRetry={result.retry} /> : !data ? <StatsSkeleton count={8} /> : (
        <div className="flex flex-col gap-5">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {totals.map(([key, value]) => (
              <div key={key} className="bg-card-2 rounded-control px-3 py-2.5">
                <dt className="text-footnote text-muted-foreground">{t(key)}</dt>
                <dd className="text-foreground mt-0.5 text-lg font-semibold tabular-nums">{format.number(value)}</dd>
              </div>
            ))}
          </dl>
          {channels.length > 0 && (
            <p className="text-footnote text-muted-foreground">
              {channels.map(([channel, c]) => t('byChannel', { channel: t.has(`channels.${channel}`) ? t(`channels.${channel}`) : channel, in: format.number(c.in), out: format.number(c.out) })).join(' · ')}
            </p>
          )}
          {data.messagesIn + data.messagesOut === 0 ? <p className="text-callout text-muted-foreground">{t('activityEmpty')}</p> : (
            <ChartWithTable
              label={t('chartLabel')}
              chart={<BarChart className="h-56" data={data.series.map((p) => ({ day: dayLabel(p.day, { month: 'short', day: 'numeric' }), [inLabel]: p.messagesIn, [outLabel]: p.messagesOut }))}
                index="day" categories={[inLabel, outLabel]} colors={['blue', 'emerald']} valueFormatter={(value: number) => format.number(value)} allowDecimals={false} />}
              columns={[t('day'), inLabel, outLabel]}
              rows={data.series.map((p) => [dayLabel(p.day, { dateStyle: 'medium' }), p.messagesIn, p.messagesOut])}
            />
          )}
        </div>
      )}
    </ConsoleSection>
  );
}
