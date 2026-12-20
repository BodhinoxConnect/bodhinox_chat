'use client';

import { PasswordForm } from './password-form';
import { DeviceSessionsCard } from './device-sessions-card';
import { MemberSessionsCard, NewDeviceApprovalCard } from './workspace-devices-card';
import { TeamTwoStepCard } from './team-two-step-card';
import { IpAllowlistCard } from './ip-allowlist-card';
import { GoogleLinkCard } from './google-link-card';
import { SettingsPanelHead } from './settings-panel-head';
import { SettingsGroup } from './settings-row';
import { useMfaState } from './privacy/step-up';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { ShieldCheck } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { loginDeviceAlertsUiEnabled } from '@/lib/auth/device-alerts-config';
import { ipAllowlistUiEnabled } from '@/lib/auth/ip-allowlist-config';
import { mfaTeamEnforcementUiEnabled } from '@/lib/auth/mfa-config';
import { Button } from '@/components/ui/button';

/**
 * "Login & security": password, two-step verification, Google sign-in and
 * where you're signed in (with sign out of one, the others, or every device).
 */
export function SecurityPanel() {
  const t = useTranslations('Settings.security');
  const mfa = useMfaState();
  const { accountRole, canManageMembers } = useAuth();
  return (
    <section data-support-area="settings.security" className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
      />
      <div className="space-y-6">
        <PasswordForm />
        <SettingsGroup
          icon={ShieldCheck}
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              {t('twoStep.title')}
              {mfa ? (
                <span className={mfa.enabled
                  ? 'rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300'
                  : 'rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground'}>
                  {mfa.enabled ? t('twoStep.on') : t('twoStep.off')}
                </span>
              ) : null}
            </span>
          }
          footer={t('twoStep.hint')}
          action={
            <Button variant="outline" className="min-h-11 sm:min-h-8" render={<Link href="/mfa" />} nativeButton={false}>
              {t('twoStep.manage')}
            </Button>
          }
        />
        <GoogleLinkCard />
        <DeviceSessionsCard />
        {mfaTeamEnforcementUiEnabled() && canManageMembers && <TeamTwoStepCard canEdit={accountRole === 'owner'} />}
        {ipAllowlistUiEnabled() && canManageMembers && <IpAllowlistCard canEdit={accountRole === 'owner'} />}
        {loginDeviceAlertsUiEnabled() && canManageMembers && (
          <>
            <NewDeviceApprovalCard canEdit={accountRole === 'owner'} />
            <MemberSessionsCard />
          </>
        )}
      </div>
    </section>
  );
}
