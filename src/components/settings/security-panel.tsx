'use client';

import { PasswordForm } from './password-form';
import { DeviceSessionsCard } from './device-sessions-card';
import { GoogleLinkCard } from './google-link-card';
import { SettingsPanelHead } from './settings-panel-head';
import { SettingsGroup, SettingsRow } from './settings-row';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { Button } from '@/components/ui/button';

/**
 * "Login & security": password, two-step verification, Google sign-in and
 * where you're signed in (with sign out of one, the others, or every device).
 */
export function SecurityPanel() {
  const t = useTranslations('Settings.security');
  return (
    <section data-support-area="settings.security" className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
      />
      <div className="space-y-4">
        <PasswordForm />
        <SettingsGroup>
          <SettingsRow label={t('twoStep.title')} hint={t('twoStep.hint')}>
            <div className="flex">
              <Button variant="outline" className="min-h-11 sm:min-h-8" render={<Link href="/mfa" />} nativeButton={false}>
                {t('twoStep.manage')}
              </Button>
            </div>
          </SettingsRow>
        </SettingsGroup>
        <GoogleLinkCard />
        <DeviceSessionsCard />
      </div>
    </section>
  );
}
