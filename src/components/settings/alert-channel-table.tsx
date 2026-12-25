'use client';

import { useTranslations } from 'next-intl';

import { Switch } from '@/components/ui/switch';
import type { NotificationPreference } from '@/lib/notifications/preferences';

export type AlertChannel = 'in_app' | 'email' | 'push';
const CHANNELS: AlertChannel[] = ['in_app', 'email', 'push'];

/** One row per event with an in-app, email and push switch. A channel that is not set up can only be turned off. */
export function AlertChannelTable({ ariaLabel, rows, saving, emailAvailable, pushAvailable, onChange }: {
  ariaLabel: string;
  rows: NotificationPreference[];
  saving: boolean;
  emailAvailable: boolean;
  pushAvailable: boolean;
  onChange: (event: NotificationPreference['event'], channel: AlertChannel, value: boolean) => void;
}) {
  const t = useTranslations('NotificationPreferences');
  const tr = useTranslations('SettingsRedesign.notifications');
  const events = useTranslations('NotificationEvents');
  const columnLabel = (channel: AlertChannel) => (channel === 'in_app' ? events('inApp') : channel === 'email' ? events('email') : tr('push'));
  return (
    <div role="table" aria-label={ariaLabel} className="divide-y divide-separator overflow-hidden rounded-group border border-separator bg-grouped-surface">
      <div role="row" className="flex min-h-[38px] items-center gap-2 bg-muted/60 px-3 text-xs font-semibold text-muted-foreground sm:gap-3 sm:px-4">
        <span role="columnheader" className="min-w-0 flex-1">{t('event')}</span>
        {CHANNELS.map((channel) => (
          <span key={channel} role="columnheader" className="w-12 shrink-0 text-center sm:w-16">{columnLabel(channel)}</span>
        ))}
      </div>
      {rows.map((pref) => {
        const label = events(`${pref.event}.label`);
        return (
          <div role="row" key={pref.event} className="flex min-h-14 items-center gap-2 px-3 py-2.5 sm:gap-3 sm:px-4">
            <div role="cell" className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground">{label}</p>
              <p className="text-xs text-muted-foreground">{events(`${pref.event}.description`)}</p>
            </div>
            <div role="cell" className="flex w-12 shrink-0 justify-center sm:w-16">
              <Switch checked={pref.in_app} disabled={saving} aria-label={t('inAppFor', { event: label })}
                onCheckedChange={(value) => onChange(pref.event, 'in_app', value)} />
            </div>
            <div role="cell" className="flex w-12 shrink-0 justify-center sm:w-16">
              <Switch checked={pref.email} disabled={saving || (!emailAvailable && !pref.email)} aria-label={t('emailFor', { event: label })}
                onCheckedChange={(value) => onChange(pref.event, 'email', value)} />
            </div>
            <div role="cell" className="flex w-12 shrink-0 justify-center sm:w-16">
              <Switch checked={pref.push} disabled={saving || (!pushAvailable && !pref.push)} aria-label={tr('pushFor', { event: label })}
                onCheckedChange={(value) => onChange(pref.event, 'push', value)} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
