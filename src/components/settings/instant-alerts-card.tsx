'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { Switch } from '@/components/ui/switch';
import { SettingsGroup, SettingsSwitchRow } from './settings-row';

const ENDPOINT = '/api/account/alert-settings';

export interface AlertSettingsView {
  settings: { instant_events: string[] };
  urgent_events: string[];
  can_manage: boolean;
  email_available: boolean;
}

/** The settings, or null while the switch is off (404) or they cannot be read. */
export async function loadInstantAlerts(signal?: AbortSignal): Promise<AlertSettingsView | null> {
  const response = await authFetch(ENDPOINT, { cache: 'no-store', signal });
  return response.ok ? ((await response.json()) as AlertSettingsView) : null;
}

/** Saves the whole list with one event switched; throws when it was not saved. */
export async function saveInstantAlert(view: AlertSettingsView, event: string, on: boolean): Promise<AlertSettingsView> {
  const instant_events = view.urgent_events.filter((e) => (e === event ? on : view.settings.instant_events.includes(e)));
  const response = await authFetch(ENDPOINT, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instant_events }),
  });
  if (!response.ok) throw new Error('save');
  return (await response.json()) as AlertSettingsView;
}

/** One switch per urgent alert; nothing for members who cannot change it. */
export function InstantAlertsGroup({ view, busy, onToggle }: {
  view: AlertSettingsView | null;
  busy: boolean;
  onToggle: (event: string, on: boolean) => void;
}) {
  const t = useTranslations('InstantAlerts');
  const events = useTranslations('NotificationEvents');
  if (!view?.can_manage) return null;
  return (
    <SettingsGroup title={t('groupTitle')} footer={t(view.email_available ? 'hint' : 'emailUnavailable')}>
      {view.urgent_events.map((event) => {
        const label = events(`${event}.label`);
        return (
          <SettingsSwitchRow key={event} title={label}
            control={<Switch checked={view.settings.instant_events.includes(event)} disabled={busy} aria-label={label}
              onCheckedChange={(on) => onToggle(event, on)} />} />
        );
      })}
    </SettingsGroup>
  );
}

/** Settings › Notifications: the workspace's urgent alerts emailed at once (v1.3-a). Saved at once, like the push preview rule. */
export function InstantAlertsCard() {
  const t = useTranslations('InstantAlerts');
  const { accountId } = useAuth();
  const [view, setView] = useState<AlertSettingsView | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    loadInstantAlerts(controller.signal)
      .catch(() => null)
      .then((next) => { if (!controller.signal.aborted) setView(next); });
    return () => controller.abort();
  }, [accountId]);

  const toggle = async (event: string, on: boolean) => {
    if (!view) return;
    setBusy(true);
    try {
      // The switch moves only once the save went through.
      setView(await saveInstantAlert(view, event, on));
      toast.success(t('saved'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };

  return <InstantAlertsGroup view={view} busy={busy} onToggle={(event, on) => void toggle(event, on)} />;
}
