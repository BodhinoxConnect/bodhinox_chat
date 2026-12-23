'use client';

// Settings -> Privacy & access (Phase 14): workspace export (owners and admins),
// support access (owners and admins) and delete my account (everyone). Leave,
// Delete workspace and Add another workspace are on Settings > General.

import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { SettingsPanelHead } from '../settings-panel-head';
import { HelpLink } from '@/components/help/help-link';
import { SupportAccess } from './support-access';
import { WorkspaceExportCard } from './workspace-export-card';
import { DeleteAccountCard } from './account-cards';

export function PrivacySection() {
  const t = useTranslations('Settings.privacy');
  const { canManageMembers } = useAuth();

  return (
    <section data-support-area="settings.privacy" className="animate-in fade-in-50 space-y-8 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} action={<HelpLink section="privacy" />} />
      {canManageMembers ? <WorkspaceExportCard /> : null}
      {canManageMembers ? <SupportAccess /> : null}
      <DeleteAccountCard />
    </section>
  );
}
