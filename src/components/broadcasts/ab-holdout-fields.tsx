'use client';

import { useTranslations } from 'next-intl';
import { InfoHint } from '@/components/ui/info-hint';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import type { AbHoldoutChoice } from '@/lib/broadcast-create';
import { DEFAULT_HOLDOUT, HOLDOUT_HOURS, HOLDOUT_PERCENTS, holdoutSplit } from './ab-test-ui';

/** "Hold back part of the audience" on the wizard's last step (v1.4-m): the share, how to pick the winner, the wait. */
export function AbHoldoutFields({ value, onChange, clicksTracked, people }: {
  value: AbHoldoutChoice | null;
  onChange: (value: AbHoldoutChoice | null) => void;
  /** Both versions have a tracked link button. */
  clicksTracked: boolean;
  /** The estimated audience; null while it is unknown. */
  people: number | null;
}) {
  const t = useTranslations('Campaigns.abTest.holdout');
  const split = value && people !== null ? holdoutSplit(people, value.percent) : null;
  return (
    <div data-testid="ab-holdout-fields" className="rounded-xl border border-border bg-card p-4 space-y-3">
      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm text-foreground">
        <span className="flex items-center gap-1">
          {t('title')}
          <InfoHint text={t('hint')} />
        </span>
        <Switch checked={value !== null} onCheckedChange={(on) => onChange(on ? DEFAULT_HOLDOUT : null)} />
      </label>
      {value && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">{t('share')}</p>
              <OptionSelect aria-label={t('share')} className="h-11" value={String(value.percent)}
                onValueChange={(v) => onChange({ ...value, percent: Number(v) })}
                options={HOLDOUT_PERCENTS.map((p) => ({ value: String(p), label: `${p}%` }))} />
            </div>
            <div className="space-y-1.5">
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                {t('metric')}
                <InfoHint text={t('readHint')} />
              </p>
              <OptionSelect aria-label={t('metric')} className="h-11" value={value.metric}
                onValueChange={(v) => onChange({ ...value, metric: v as AbHoldoutChoice['metric'] })}
                options={(['read', 'click', 'reply'] as const).map((m) => ({ value: m, label: t(`metrics.${m}`), disabled: m === 'click' && !clicksTracked }))} />
            </div>
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">{t('wait')}</p>
              <OptionSelect aria-label={t('wait')} className="h-11" value={String(value.waitHours)}
                onValueChange={(v) => onChange({ ...value, waitHours: Number(v) })}
                options={HOLDOUT_HOURS.map((h) => ({ value: String(h), label: t('hours', { count: h }) }))} />
            </div>
          </div>
          {!clicksTracked && <p className="text-xs text-muted-foreground">{t('clickNeedsLink')}</p>}
          {split && (
            <p className="text-sm text-foreground">
              {t('split', { a: split.a.toLocaleString(), b: split.b.toLocaleString(), held: split.held.toLocaleString() })}
            </p>
          )}
          {split?.tooFew && <p className="text-xs text-amber-700 dark:text-amber-400">{t('tooFew')}</p>}
        </>
      )}
    </div>
  );
}
