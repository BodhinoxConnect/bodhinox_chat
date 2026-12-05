'use client';

// Setup → Helpers (managed AI PR 5): the assistant helpers for staff (suggested replies, summaries,
// auto-labelling, translation) as switches in the grouped list. Reads GET /api/ai/settings and saves
// each switch at once through PUT /api/ai/settings (admins with 'ai.settings'; others see nothing).

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Switch } from '@/components/ui/switch';
import { FEATURES, type SettingKey } from '@/components/ai/features/features-view';
import { SettingsGroup, SettingsSwitchRow } from './settings-row';

/** The helpers shown in Setup, in this order. */
export const SETUP_HELPERS = ['suggest', 'summary', 'label', 'translate'] as const;
const ROWS = SETUP_HELPERS.map((key) => FEATURES.find((f) => f.key === key)!);

export function AiHelpersGroup({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('AiStudio');
  const ts = useTranslations('Settings.aiConfig.setup');
  const [settings, setSettings] = useState<Record<SettingKey, boolean> | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/ai/settings', { cache: 'no-store' });
      if (res.ok) setSettings((await res.json()).settings);
    } catch { /* the group stays hidden */ }
  }, []);
  useEffect(() => { if (canEdit) void load(); }, [canEdit, load]);

  if (!canEdit || !settings) return null;

  const toggle = async (setting: SettingKey, on: boolean, name: string) => {
    setBusy(true);
    try {
      const res = await authFetch('/api/ai/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [setting]: on }),
      });
      if (!res.ok) throw new Error();
      setSettings((await res.json()).settings);
      toast.success(t(on ? 'features.turnedOn' : 'features.turnedOff', { name }));
    } catch {
      toast.error(t('common.failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup title={ts('helpersTitle')} footer={ts('helpersFooter')} testId="ai-setup-helpers">
      {ROWS.map(({ key, setting }) => {
        const name = t(`features.items.${key}.name`);
        return (
          <SettingsSwitchRow key={key} title={name} description={t(`features.items.${key}.desc`)}
            control={<Switch checked={settings[setting] === true} disabled={busy} aria-label={name}
              onCheckedChange={(v: boolean) => void toggle(setting, v, name)} />} />
        );
      })}
    </SettingsGroup>
  );
}
