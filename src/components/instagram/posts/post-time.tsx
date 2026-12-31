'use client';

// "Publish: Now or Later" with the date and time, in the workspace time zone (v3.3-d): in the editor of a post, and where one that
// was not published gets a new time. `rows` is drawn inside FormRows.
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { DatePicker } from '@/components/ui/date-picker';
import { FormRow } from '@/components/ui/form-rows';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fetchWorkspaceTimeZone } from '@/lib/broadcasts/campaign-client';
import { fromZonedInput, isoToZonedInput, timeZoneShortLabel, toZonedInput } from '@/lib/time/workspace-time';
import { POST_LIMITS, timeProblem } from './post-api';

const DAY_MS = 86_400_000;

type Moment = { at: string } | { code: string };
const checked = (date: Date | null): Moment => {
  if (!date) return { code: 'time_invalid' };
  const wrong = timeProblem(date, new Date());
  return wrong ? { code: wrong } : { at: date.toISOString() };
};

/** The moment of a picked date and time in the workspace zone, or the code of what is wrong with it. */
export function useZonedMoment() {
  const customRole = !!useAuth().access;
  const { timeZone, setTimeZone } = useWorkspaceTime();
  return async (at: string): Promise<Moment> => {
    // The app shows India time when the zone could not be read, so a publishing time asks again. Another zone than the one
    // shown is corrected on screen first, not used unseen.
    const zone = await fetchWorkspaceTimeZone(customRole).catch(() => null);
    if (!zone) return { code: 'network' };
    if (zone !== timeZone) {
      setTimeZone(zone);
      return { code: 'zone_changed' };
    }
    return checked(fromZonedInput(at, zone));
  };
}

/** `stored`: the moment the post has already. */
export function usePostTime({ stored, disabled, onChange }: { stored: string | null; disabled: boolean; onChange: () => void }) {
  const t = useTranslations('InstagramPosts.sheet');
  const locale = useLocale();
  const id = useId();
  const zonedMoment = useZonedMoment();
  const { timeZone, loaded: zoneLoaded } = useWorkspaceTime();
  const [when, setWhen] = useState<'now' | 'schedule'>(stored ? 'schedule' : 'now');
  // Null: not touched, so the stored moment is shown (in the workspace zone, which may still be loading) and sent as it is.
  const [picked, setPicked] = useState<string | null>(null);
  const at = picked ?? isoToZonedInput(stored, timeZone);
  const now = new Date();

  /** The moment to publish, or the code of what is wrong with it. */
  const moment = async (): Promise<Moment> => (!at ? { code: 'time_missing' } : picked === null && stored ? checked(new Date(stored)) : zonedMoment(at));

  const rows = (
    <>
      <FormRow label={t('when')}>
        <SegmentedControl size="sm" aria-label={t('when')} value={when} onValueChange={(next) => { if (!disabled) { setWhen(next); onChange(); } }}
          options={[{ value: 'now', label: t('whenNow') }, { value: 'schedule', label: t('whenLater') }]} />
      </FormRow>
      {when === 'schedule' && (
        <FormRow label={t('time')} htmlFor={`${id}-time`} help={<span id={`${id}-zone`}>{`${timeZone.replace(/_/g, ' ')} (${timeZoneShortLabel(timeZone, locale)})`}</span>}>
          <DatePicker time id={`${id}-time`} label={t('time')} variant="field" className="w-56 max-w-full" value={at} onChange={(next) => { setPicked(next); onChange(); }}
            disabled={disabled || !zoneLoaded} today={toZonedInput(now, timeZone).slice(0, 10)} min={toZonedInput(now, timeZone)}
            max={toZonedInput(new Date(now.getTime() + POST_LIMITS.daysAhead * DAY_MS), timeZone)} aria-describedby={`${id}-zone`} />
        </FormRow>
      )}
    </>
  );
  return { when, setWhen, picked, setPicked, at, moment, rows };
}
