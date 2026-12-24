'use client';

import type { CSSProperties } from 'react';
import { useTranslations } from 'next-intl';

import { usePercent } from '@/components/analytics/insights/format';
import { cn } from '@/lib/utils';
import { MIN_FUNNEL } from './rules';

export interface FunnelStep {
  key: string;
  name: string;
  /** Null while it is not known: the row shows a dash. */
  value: number | null;
  /** step: everyone here was in the step before. outcome: a result of its own. failed: a loss. */
  kind: 'step' | 'outcome' | 'failed';
  /** What an outcome is a share of ("10% of delivered"). */
  of?: string;
  /** What the rate is out of, when this step does not cover everyone in the first one. */
  whole?: number;
}

/** Where the largest loss between two following steps is; -1 when the numbers are too small to say. */
export function biggestDrop(steps: FunnelStep[]): number {
  const nested = steps.map((s, i) => ({ ...s, i })).filter((s) => s.kind === 'step');
  if ((nested[0]?.value ?? 0) < MIN_FUNNEL) return -1;
  let at = -1, most = 0;
  nested.slice(1).forEach((s, k) => {
    const lost = (nested[k].value ?? 0) - (s.value ?? 0);
    if (lost > most) { most = lost; at = s.i; }
  });
  return at;
}

/** Steps on one scale. The pale part of a bar is who was lost since the step before. */
export function FunnelSteps({ label, steps, format, mode = 'counts', compact }: {
  label: string;
  steps: FunnelStep[];
  format: (value: number) => string;
  mode?: 'counts' | 'rates';
  /** In a window: one line per step from 640px, so it fits without scrolling. */
  compact?: boolean;
}) {
  const t = useTranslations('Analytics.kit.funnel');
  const percent = usePercent();
  const whole = Math.max(steps[0]?.value ?? 0, 0);
  const width = (value: number) => (whole ? `${Math.min(100, (value / whole) * 100).toFixed(1)}%` : '0%');
  const drop = biggestDrop(steps);
  const nested = steps.filter((s) => s.kind === 'step');
  return (
    <ol aria-label={label} className={cn('grid gap-4', compact && 'sm:gap-2.5')}>
      {steps.map((s, i) => {
        const place = nested.indexOf(s);
        const before = place > 0 ? nested[place - 1].value : null;
        const value = s.value ?? 0;
        const known = s.value != null;
        const color = s.kind === 'failed' ? 'var(--destructive)' : `color-mix(in srgb, var(--primary) ${s.kind === 'step' ? 100 : 62}%, var(--grouped-surface))`;
        return (
          <li key={s.key} className="grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(7rem,20%)_minmax(0,1fr)] sm:items-center">
            <span className={cn('flex items-baseline justify-between gap-3', !compact && 'sm:block')}>
              <span className="block text-sm font-medium text-foreground">{s.name}</span>
              <strong className="text-lg leading-tight font-semibold tabular-nums">
                {!known ? '–' : mode === 'rates' && (s.whole ?? whole) ? percent(value, s.whole ?? whole) : format(value)}
              </strong>
            </span>
            <span className={cn('min-w-0', compact && 'sm:grid sm:grid-cols-[minmax(0,1fr)_11rem] sm:items-center sm:gap-x-3')}>
              <span aria-hidden className={cn('relative block h-8 overflow-hidden rounded-lg bg-muted/60', compact && 'sm:h-6')}>
                {before != null && known && <i className="viz-step absolute inset-y-0 start-0 rounded-lg" style={{ width: width(before), background: 'color-mix(in srgb, var(--primary) 14%, transparent)', '--i': i } as CSSProperties} />}
                {value > 0 && <i className="viz-step absolute inset-y-0 start-0 min-w-1 rounded-lg transition-[width] duration-300" style={{ width: width(value), background: color, '--i': i } as CSSProperties} />}
              </span>
              <span className={cn('mt-1 flex min-h-4 flex-wrap items-center gap-x-2 text-xs text-muted-foreground tabular-nums', compact && 'sm:mt-0')}>
                {before != null && known && before > 0
                  ? <span>{t('continued', { percent: percent(value, before), count: format(Math.max(0, before - value)) })}</span>
                  : s.of && known ? <span>{s.of}</span> : null}
                {i === drop && <span className="font-semibold text-destructive">{t('biggestDrop')}</span>}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
