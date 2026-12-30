'use client';

/** A scheduled campaign's new time. Picked and sent in the workspace time zone, whatever zone the browser is in. */
import { useId } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fetchWorkspaceTimeZone } from '@/lib/broadcasts/campaign-client';
import { END_OF_DAY, scheduleLocalToUtc } from '@/lib/broadcasts/schedule-time';
import { timeZoneShortLabel } from '@/lib/time/workspace-time';

export function RescheduleRow({ value, onChange, busy, onReschedule, dayOnly = false }: {
  /** The picked wall-clock time, "YYYY-MM-DDTHH:MM". */
  value: string;
  onChange: (value: string) => void;
  busy: boolean;
  onReschedule: (scheduledAt: string) => void;
  /** With a time per person (backlog 92) only the day is chosen. */
  dayOnly?: boolean;
}) {
  const t = useTranslations('Broadcasts.detail');
  const { timeZone, loaded, setTimeZone } = useWorkspaceTime();
  const customRole = !!useAuth().access;
  const locale = useLocale();
  const zoneId = useId();
  const submit = async () => {
    // The app falls back to India time when the zone could not be read, so a send time asks again. Another zone than
    // the one shown is corrected on screen first, not used unseen.
    const zone = await fetchWorkspaceTimeZone(customRole).catch(() => null);
    if (zone && zone !== timeZone) setTimeZone(zone);
    const at = zone === timeZone ? scheduleLocalToUtc(dayOnly ? value.slice(0, 10) + END_OF_DAY : value, timeZone) : null;
    if (at) onReschedule(at.toISOString());
    // Also a time the clock skips that day (daylight saving).
    else toast.error(t('scheduleFailed'));
  };
  return (
    <>
      <DatePicker time={!dayOnly} label={t('newTime')} value={value} onChange={onChange} aria-describedby={zoneId} />
      <span id={zoneId} className="text-sm text-muted-foreground">{`${timeZone.replace(/_/g, ' ')} (${timeZoneShortLabel(timeZone, locale)})`}</span>
      <Button variant="outline" size="sm" disabled={!value || !loaded || busy} onClick={() => void submit()}>{t('reschedule')}</Button>
    </>
  );
}
