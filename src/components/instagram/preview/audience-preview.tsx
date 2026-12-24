'use client';

// P4 UI preview (System B): Instagram › Insights › Followers and audience. All numbers are samples.
// System A wires a daily job that reads the Instagram account insights (follower_count, reach,
// online_followers, audience city/age) into a rollup table, served on GET /api/analytics/instagram
// with the page's range and account filter. Plain CSS bars: no new chart library.

import { useFormatter, useTranslations } from 'next-intl';
import { Clock, TrendingUp, Users } from 'lucide-react';

import { PreviewPill } from '@/components/preview/preview-kit';
import { cn } from '@/lib/utils';

// P4 UI preview: sample figures.
const SAMPLE = {
  followers: 12480,
  growthPct: 3.2,
  newFollowers: 386,
  reach: 48200,
  reachPct: 11,
  weekly: [118, 96, 140, 152, 131, 174, 162, 190, 205, 188, 236, 254],
  hours: [
    { label: '9 AM', value: 32 }, { label: '12 PM', value: 58 }, { label: '3 PM', value: 46 },
    { label: '6 PM', value: 81 }, { label: '8 PM', value: 100 }, { label: '10 PM', value: 64 },
  ],
  bestDay: 'Thursday',
  cities: [
    { name: 'Mumbai', pct: 24 }, { name: 'Delhi', pct: 18 }, { name: 'Bengaluru', pct: 14 }, { name: 'Pune', pct: 9 },
  ],
};

function Stat({ label, value, note, up }: { label: string; value: string; note?: string; up?: boolean }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">{value}</p>
      {note && <p className={cn('mt-1 text-[11px]', up ? 'text-emerald-700 dark:text-emerald-300' : 'text-muted-foreground')}>{note}</p>}
    </div>
  );
}

export function AudiencePreview() {
  const t = useTranslations('P4Preview.instagram');
  const format = useFormatter();
  const maxWeek = Math.max(...SAMPLE.weekly);
  const bestHour = SAMPLE.hours.reduce((a, b) => (b.value > a.value ? b : a));
  return (
    <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="ig-audience-preview">
      <div className="flex flex-wrap items-center gap-2">
        <Users className="size-4 text-primary" aria-hidden />
        <h2 id="ig-audience-preview" className="text-base font-semibold text-foreground">{t('audience.title')}</h2>
        <PreviewPill />
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={t('audience.followers')} value={format.number(SAMPLE.followers)}
          note={t('audience.growthNote', { pct: SAMPLE.growthPct })} up />
        <Stat label={t('audience.newFollowers')} value={format.number(SAMPLE.newFollowers)} note={t('audience.last30')} />
        <Stat label={t('audience.reach')} value={format.number(SAMPLE.reach)} note={t('audience.reachNote', { pct: SAMPLE.reachPct })} up />
        <Stat label={t('audience.bestTime')} value={bestHour.label} note={t('audience.bestDay', { day: SAMPLE.bestDay })} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-2 rounded-xl bg-muted p-3">
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <TrendingUp className="size-4 text-muted-foreground" aria-hidden />{t('audience.growthChart')}
          </p>
          <div className="flex h-32 items-end gap-1" role="img" aria-label={t('audience.growthChart')}>
            {SAMPLE.weekly.map((value, i) => (
              <div key={i} className="flex-1 rounded-t-md bg-primary/70" style={{ height: `${(value / maxWeek) * 100}%` }}
                title={t('audience.weekValue', { n: i + 1, value })} />
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">{t('audience.growthAxis')}</p>
        </div>

        <div className="space-y-2 rounded-xl bg-muted p-3">
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Clock className="size-4 text-muted-foreground" aria-hidden />{t('audience.activeHours')}
          </p>
          <ul className="space-y-1.5">
            {SAMPLE.hours.map((hour) => (
              <li key={hour.label} className="flex items-center gap-2 text-xs">
                <span className="w-12 shrink-0 text-muted-foreground">{hour.label}</span>
                <span className="h-2.5 flex-1 overflow-hidden rounded-full bg-card">
                  <span className={cn('block h-full rounded-full', hour === bestHour ? 'bg-emerald-500' : 'bg-primary/50')}
                    style={{ width: `${hour.value}%` }} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-sm font-medium text-foreground">{t('audience.topCities')}</p>
        <div className="flex flex-wrap gap-2">
          {SAMPLE.cities.map((city) => (
            <span key={city.name} className="rounded-full bg-muted px-3 py-1 text-xs text-foreground">
              {city.name} <span className="tabular-nums text-muted-foreground">{city.pct}%</span>
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}
