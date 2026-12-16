'use client';

import { useState } from 'react';
import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { SettingsSwitchRow } from '@/components/settings/settings-row';
import { Button } from '@/components/ui/button';
import { promptInstall, useInstallState, type InstallState } from './install-state';
import { IosInstallSheet } from './ios-install-sheet';

export function InstallAppRowView({ state, onInstall }: { state: InstallState; onInstall: () => void }) {
  const t = useTranslations('Pwa');
  if (state === 'off' || state === 'unavailable') return null;
  if (state === 'installed')
    return (
      <SettingsSwitchRow
        title={t('settingsTitle')}
        description={t('settingsInstalled')}
        control={<Check className="size-4 text-muted-foreground" aria-hidden />}
      />
    );
  return (
    <SettingsSwitchRow
      title={t('settingsTitle')}
      description={t(state === 'ios' ? 'settingsDescIos' : 'settingsDescPrompt')}
      control={<Button type="button" variant="outline" size="sm" onClick={onInstall}>{t('installAction')}</Button>}
    />
  );
}

/** Settings row to install the app; nothing while the switch is off or the browser cannot install. */
export function InstallAppRow() {
  const state = useInstallState();
  const [stepsOpen, setStepsOpen] = useState(false);
  return (
    <>
      <InstallAppRowView state={state} onInstall={() => (state === 'ios' ? setStepsOpen(true) : void promptInstall())} />
      {state === 'ios' && <IosInstallSheet open={stepsOpen} onOpenChange={setStepsOpen} />}
    </>
  );
}
