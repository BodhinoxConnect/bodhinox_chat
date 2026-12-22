'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import type { MemberAlertDefaults } from '@/lib/notifications/member-alert-defaults';
import { AlertChannelTable } from './alert-channel-table';
import { SettingsGroup, SettingsSwitchRow } from './settings-row';

const ENDPOINT = '/api/account/member-alert-defaults';

export interface MemberAlertDefaultsView {
  defaults: MemberAlertDefaults | null;
  since: string | null;
  /** The built-in choice per event, to start from. */
  events: MemberAlertDefaults['events'];
  email_available: boolean;
  push_available: boolean;
}

/** Settings › Notifications: the alerts new members start with (v3.0-g). Admins and owners only (others get 403 and see nothing). Saved at once. */
export function MemberAlertDefaultsCard() {
  const t = useTranslations('MemberAlertDefaults');
  const { accountId } = useAuth();
  const [view, setView] = useState<MemberAlertDefaultsView | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    authFetch(ENDPOINT, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => (response.ok ? ((await response.json()) as MemberAlertDefaultsView) : null))
      .catch(() => null)
      .then((next) => { if (!controller.signal.aborted) setView(next); });
    return () => controller.abort();
  }, [accountId]);

  if (!view) return null;
  const { defaults } = view;
  // An event that got its own switch after the defaults were saved shows the built-in choice.
  const rows = view.events.map((row) => defaults?.events.find((e) => e.event === row.event) ?? row);

  const save = async (next: MemberAlertDefaults | null) => {
    setBusy(true);
    try {
      const response = await authFetch(ENDPOINT, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaults: next }),
      });
      if (!response.ok) throw new Error('save');
      setView((await response.json()) as MemberAlertDefaultsView);
      toast.success(t('saved'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <SettingsGroup title={t('groupTitle')} footer={t('hint')}>
        <SettingsSwitchRow title={t('enable')}
          control={<Switch checked={defaults !== null} disabled={busy} aria-label={t('enable')}
            onCheckedChange={(on) => void save(on ? { events: view.events, sound: false, sound_volume: 70 } : null)} />} />
        {defaults && (
          <SettingsSwitchRow title={t('sound')}
            control={<Switch checked={defaults.sound} disabled={busy} aria-label={t('sound')}
              onCheckedChange={(sound) => void save({ ...defaults, events: rows, sound })} />} />
        )}
      </SettingsGroup>
      {defaults && (
        <AlertChannelTable ariaLabel={t('groupTitle')} rows={rows} saving={busy} emailAvailable={view.email_available} pushAvailable={view.push_available}
          onChange={(event, channel, value) => void save({ ...defaults, events: rows.map((r) => (r.event === event ? { ...r, [channel]: value } : r)) })} />
      )}
    </div>
  );
}
