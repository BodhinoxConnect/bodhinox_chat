'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { OptionSelect } from '@/components/ui/option-select';
import { SettingsGroup, SettingsSwitchRow } from './settings-row';

const ENDPOINT = '/api/account/failure-summary';
const CADENCES = ['off', 'daily', 'weekly'] as const;

export interface FailureSummaryView {
  cadence: string;
  can_manage: boolean;
}

/** The setting, or null while the switch is off (404) or it cannot be read. */
export async function loadFailureSummary(signal?: AbortSignal): Promise<FailureSummaryView | null> {
  const response = await authFetch(ENDPOINT, { cache: 'no-store', signal });
  return response.ok ? ((await response.json()) as FailureSummaryView) : null;
}

/** Throws when it was not saved. */
export async function saveFailureSummaryCadence(cadence: string): Promise<FailureSummaryView> {
  const response = await authFetch(ENDPOINT, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cadence }),
  });
  if (!response.ok) throw new Error('save');
  return (await response.json()) as FailureSummaryView;
}

/** One row; nothing for members who cannot change it. */
export function FailureSummaryGroup({ view, busy, onChange }: {
  view: FailureSummaryView | null;
  busy: boolean;
  onChange: (cadence: string) => void;
}) {
  const t = useTranslations('FailureSummary');
  if (!view?.can_manage) return null;
  return (
    <SettingsGroup title={t('groupTitle')} footer={t('hint')}>
      <SettingsSwitchRow title={t('rowTitle')}
        control={<OptionSelect fit value={view.cadence} disabled={busy} aria-label={t('rowTitle')} onValueChange={onChange}
          options={CADENCES.map((value) => ({ value, label: t(value) }))} />} />
    </SettingsGroup>
  );
}

/** Settings › Notifications: the daily or weekly summary of failed automations (v1.3-d). Saved at once. */
export function FailureSummaryCard() {
  const t = useTranslations('FailureSummary');
  const { accountId } = useAuth();
  const [view, setView] = useState<FailureSummaryView | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    loadFailureSummary(controller.signal)
      .catch(() => null)
      .then((next) => { if (!controller.signal.aborted) setView(next); });
    return () => controller.abort();
  }, [accountId]);

  const change = async (cadence: string) => {
    if (!view || cadence === view.cadence) return;
    setBusy(true);
    try {
      // The value moves only once the save went through.
      setView(await saveFailureSummaryCadence(cadence));
      toast.success(t('saved'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };

  return <FailureSummaryGroup view={view} busy={busy} onChange={(cadence) => void change(cadence)} />;
}
