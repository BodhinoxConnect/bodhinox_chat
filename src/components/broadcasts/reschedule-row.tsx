'use client';

/** A scheduled campaign's new time. Picked and sent in the workspace time zone, whatever zone the browser is in. */
import { useId } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { scheduleLocalToUtc } from '@/lib/broadcasts/schedule-time';
import { timeZoneShortLabel } from '@/lib/time/workspace-time';

export function RescheduleRow({ value, onChange, busy, onReschedule }: {
  /** The picked wall-clock time, "YYYY-MM-DDTHH:MM". */
  value: string;
  onChange: (value: string) => void;
  busy: boolean;
  onReschedule: (scheduledAt: string) => void;
}) {
  const t = useTranslations('Broadcasts.detail');
  const { timeZone, loaded } = useWorkspaceTime();
  const locale = useLocale();
  const zoneId = useId();
  const submit = () => {
    const at = scheduleLocalToUtc(value, timeZone);
    if (at) onReschedule(at.toISOString());
    // A time the clock skips that day (daylight saving).
    else toast.error(t('scheduleFailed'));
  };
  return (
    <>
      <DatePicker time label={t('newTime')} value={value} onChange={onChange} aria-describedby={zoneId} />
      <span id={zoneId} className="text-sm text-muted-foreground">{`${timeZone.replace(/_/g, ' ')} (${timeZoneShortLabel(timeZone, locale)})`}</span>
      <Button variant="outline" size="sm" disabled={!value || !loaded || busy} onClick={submit}>{t('reschedule')}</Button>
    </>
  );
}
