'use client';

/**
 * The clock time / business hours choice for first replies (v3.0-e). Nothing
 * while the measure is off on this deployment. Before it is started, admins and
 * owners see "Start measuring"; after that everyone can switch their own view,
 * and admins and owners can make the shown measure the workspace default.
 */

import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { ReplyMeasure } from '@/lib/analytics/reply-time-config';
import { useAnalyticsFilters, type ReplyTimeOptions } from './context';
import { MiniToggle } from './parts';

export function ReplyMeasureControl() {
  const { options, measure, setMeasure, setReplyTime } = useAnalyticsFilters();
  return <ReplyMeasureView info={options?.replyTime ?? null} measure={measure} onMeasure={setMeasure} onSaved={setReplyTime} />;
}

export function ReplyMeasureView({ info, measure, onMeasure, onSaved }: {
  info: ReplyTimeOptions | null;
  measure: ReplyMeasure;
  onMeasure: (measure: ReplyMeasure) => void;
  onSaved: (info: ReplyTimeOptions) => void;
}) {
  const t = useTranslations('Analytics.insights.replyMeasure');
  const format = useFormatter();
  const [saving, setSaving] = useState(false);
  if (!info || (!info.since && !info.canEdit)) return null;

  const save = async (value: ReplyMeasure) => {
    setSaving(true);
    try {
      const res = await authFetch('/api/analytics/options', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ default_measure: value }),
      });
      const body = (await res.json().catch(() => null)) as { replyTime?: ReplyTimeOptions; error?: string } | null;
      if (!res.ok || !body?.replyTime) {
        toast.error(body?.error || t('saveFailed'));
        return;
      }
      onSaved(body.replyTime);
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  if (!info.since)
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 text-xs text-muted-foreground">{t('startHint')}</p>
        <Button size="sm" variant="outline" disabled={saving} onClick={() => void save('clock')}>{t('start')}</Button>
      </div>
    );
  const since = format.dateTime(new Date(`${info.since}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' });
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <MiniToggle label={t('label')} value={measure} options={[['clock', t('clock')], ['open', t('open')]]} onChange={onMeasure} />
      {info.canEdit && measure !== info.defaultMeasure && (
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save(measure)}>{t('useDefault')}</Button>
      )}
      <p className="min-w-0 text-xs text-muted-foreground">{t('since', { date: since })}{measure === 'open' ? ` ${t('dash')}` : ''}</p>
    </div>
  );
}
