'use client';

/**
 * Overview: new chats per day against their usual range, an estimate of the next days and the odd days in words.
 * Left out for ranges the server gives no outlook for.
 */

import { useMemo } from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { useExplore } from '@/components/analytics/builder/use-explore';
import { useExploreWords } from '@/components/analytics/builder/words';
import { Block } from '@/components/analytics/kit/block';
import type { ExploreQuery } from '@/lib/analytics/explore/types';
import { CHART_COLORS, XYChart } from './charts';
import { useAnalyticsFilters } from './context';

/** Odd days listed, the latest first. */
const MAX_ODD = 5;

export function OutlookBlock() {
  const t = useTranslations('Analytics.outlook');
  const format = useFormatter();
  const words = useExploreWords();
  const { channel } = useAnalyticsFilters();
  const queries = useMemo<ExploreQuery[]>(
    () => [{ id: 'outlook-new', measures: ['chats.new'], group: 'day', split: null, channel: channel || null, where: [], outlook: true }],
    [channel],
  );
  const { answers, range, refreshing, error, retry } = useExplore(queries);
  const answer = answers['outlook-new'];
  const outlook = answer?.outlook;
  if (answer && answer.status !== 'error' && !outlook) return null;
  const failed = answer ? answer.status === 'error' : error;

  const rows = answer?.rows ?? [];
  const next = outlook?.next ?? [];
  const keys = [...rows.map((r) => r.key), ...next.map((p) => p.key)];
  const points = keys.map((key) => words.value('day', { key }, range ? { days: range.range.days } : null));
  const usual = new Map([...(outlook?.band ?? []), ...next].map((p) => [p.key, p]));
  const odd = outlook?.odd ?? [];
  const total = next.reduce((sum, p) => sum + p.value, 0);
  // Days do not all miss the same way, so the period's range is narrower than the daily ranges added up.
  const half = Math.hypot(...next.map((p) => (p.high - p.low) / 2));
  const day = (key: string) => format.dateTime(new Date(`${key}T00:00:00Z`), { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const enough = !!outlook && (outlook.band.length > 0 || next.length > 0);

  return (
    <Block title={t('title')} sub={enough ? t('sub') : undefined} height="h-[220px]" loading={!answer && !failed} refreshing={refreshing} error={failed} onRetry={retry}>
      {!enough ? <p className="text-sm text-muted-foreground">{t('notYet')}</p> : (
        <div className="space-y-3">
          {next.length > 0 && <p className="text-[15px] font-medium text-balance">{t('next', { count: total, days: next.length, low: Math.round(Math.max(0, total - half)), high: Math.round(total + half) })}</p>}
          <XYChart label={t('title')} height={220} labels={points.map((p) => p.label)} long={points.map((p) => p.long)}
            series={[{ key: 'new', name: words.measure('chats.new'), color: CHART_COLORS.primary, values: [...rows.map((r) => r.values[0]), ...next.map((p) => p.value)] }]}
            band={{ low: keys.map((k) => usual.get(k)?.low ?? null), high: keys.map((k) => usual.get(k)?.high ?? null), label: t('usual') }}
            ahead={next.length} marks={odd.map((p) => keys.indexOf(p.key)).filter((i) => i >= 0)}
            format={(v) => (v == null ? '–' : format.number(v))} />
          {odd.length > 0 && (
            <ul aria-label={t('oddTitle')} className="divide-y divide-separator text-[13px]">
              {odd.slice(-MAX_ODD).reverse().map((p) => (
                <li key={p.key} className="py-2">{t('odd', { day: day(p.key), count: p.value, low: p.low, high: p.high })}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Block>
  );
}
