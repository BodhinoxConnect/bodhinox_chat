'use client';

import { useTranslations } from 'next-intl';
import { TimePicker } from '@/components/ui/date-picker';
import { InfoHint } from '@/components/ui/info-hint';
import { OptionSelect } from '@/components/ui/option-select';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { DEFAULT_SEND_TIME, quietHoursLeaveTime, SEND_TIME_MODES, sendTimeValid, type SendTime, type SendTimeMode, type SendTimePreview } from '@/lib/broadcasts/local-time-flag';
import { formatClock, parseClock } from '@/lib/notifications/quiet-hours';

export type SendTimeProblem = 'order' | 'quiet' | 'offer';
export const SEND_TIME_PROBLEM_ID = 'campaign-send-time-problem';

/** Why the campaign cannot be created like this, by the rules of createCampaign; `quiet` only where quiet hours hold the template. */
export function sendTimeProblem(value: SendTime | null, quiet: { start: string; end: string } | null, preview: SendTimePreview | null, offerEnds: number[]): SendTimeProblem | null {
  if (!value) return null;
  if (!sendTimeValid(value)) return 'order';
  const from = quiet && parseClock(quiet.start), until = quiet && parseClock(quiet.end);
  if (typeof from === 'number' && typeof until === 'number' && !quietHoursLeaveTime(value, from, until)) return 'quiet';
  return preview && offerEnds.some((end) => end <= Date.parse(preview.lastAt)) ? 'offer' : null;
}

/** The time of day at which each person gets the campaign, where they are (backlog 92); null = the same moment for everyone. */
export function SendTimeField({ value, onChange, preview, zone, problem, blocked, planAllows }: {
  value: SendTime | null;
  onChange: (value: SendTime | null) => void;
  preview: SendTimePreview | null;
  zone: string;
  problem: SendTimeProblem | null;
  /** Why it cannot be chosen now: people are held back for an A/B test, or the template is still in review. */
  blocked: 'holdout' | 'awaiting' | null;
  planAllows: boolean;
}) {
  const t = useTranslations('Campaigns.sendTime');
  const time = (key: 'start' | 'latest', label: string) => value && (
    <TimePicker label={label} value={formatClock(value[key])} className="w-32"
      onChange={(text) => { const minutes = parseClock(text); if (minutes !== null) onChange({ ...value, [key]: minutes }); }} />
  );
  return (
    <div className="space-y-3 border-t border-border pt-3 text-sm text-foreground" data-testid="campaign-send-time">
      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <label htmlFor="campaign-send-time-mode">{t('title')}</label>
          <InfoHint text={t('hint')} />
          {!planAllows && <UpgradeBadge />}
        </div>
        <OptionSelect id="campaign-send-time-mode" className="h-11" disabled={!planAllows || blocked !== null} value={value?.mode ?? ''}
          onValueChange={(mode) => onChange(mode ? { ...(value ?? DEFAULT_SEND_TIME), mode: mode as SendTimeMode } : null)}
          options={[{ value: '', label: t('mode.same') }, ...SEND_TIME_MODES.map((mode) => ({ value: mode, label: t(`mode.${mode}`) }))]} />
        {blocked && <p className="text-xs text-muted-foreground">{t(`blocked.${blocked}`)}</p>}
      </div>
      {value && (
        <>
          {value.mode === 'best' && <p className="text-xs text-muted-foreground">{t('bestHint')}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {time('start', t('start'))}
            <span className="text-muted-foreground">{t('latest')}</span>
            {time('latest', t('latest'))}
          </div>
          {problem ? <p id={SEND_TIME_PROBLEM_ID} role="alert" className="text-sm text-destructive">{t(`problem.${problem}`)}</p> : preview && (
            <div role="status" className="space-y-1 text-xs text-muted-foreground empty:hidden">
              {preview.unknownZone > 0 && <p>{t('unknownZone', { count: preview.unknownZone, zone })}</p>}
              {!!preview.nextDay && <p>{t('nextDay', { count: preview.nextDay })}</p>}
              {preview.nextDay === null && preview.extraDays > 0 && <p>{t('nextDayBest')}</p>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
