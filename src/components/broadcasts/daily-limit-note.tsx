'use client';

// The wizard's lines about the sending number's own daily limit (backlog 79): how many days the campaign takes, how Meta's limit
// differs, and why it cannot be sent like this. Nothing for a number without a limit.
import { useTranslations } from 'next-intl';

import type { DailyLimitPlan } from './daily-limit-ui';
import { MAX_CAMPAIGN_DAYS } from '@/lib/broadcasts/daily-limit-flag';

export const DAILY_LIMIT_REFUSED_ID = 'campaign-daily-limit-refused';

export function DailyLimitNote({ people, perDay, metaPerDay, plan }: { people: number; perDay: number; metaPerDay: number | null; plan: DailyLimitPlan }) {
  const t = useTranslations('Campaigns.dailyLimit');
  const { days, refusal } = plan;
  return (
    <div data-testid="campaign-daily-limit" className="space-y-2 border-t border-border pt-3 empty:hidden">
      {days > 1 && (
        <div>
          <p className="text-sm font-medium text-foreground">{t('days', { people, days })}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('daysHint', { limit: perDay })}</p>
        </div>
      )}
      {metaPerDay !== null && perDay > metaPerDay && <AboveMetaNote meta={metaPerDay} />}
      {refusal && (
        <p id={DAILY_LIMIT_REFUSED_ID} role="alert" className="text-sm text-destructive">
          {refusal === 'tooLong' ? t('tooLong', { days, limit: perDay, max: MAX_CAMPAIGN_DAYS }) : t('offerTooEarly')}
        </p>
      )}
    </div>
  );
}

/** The own limit is higher than what Meta lets the number send. */
export function AboveMetaNote({ meta }: { meta: number }) {
  const t = useTranslations('Campaigns.dailyLimit');
  return (
    <p role="status" className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs text-amber-700 dark:text-amber-400">
      {t('aboveMeta', { meta })}
    </p>
  );
}
