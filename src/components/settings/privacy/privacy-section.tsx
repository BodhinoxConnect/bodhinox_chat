'use client';

// Settings -> Privacy & access (Phase 14): workspace export (owners and admins),
// support access (owners and admins), create another workspace and delete my
// account (everyone). Leave and Delete workspace are rows of Settings > General.

import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { SettingsPanelHead } from '../settings-panel-head';
import { HelpLink } from '@/components/help/help-link';
import { SupportAccess } from './support-access';
import { WorkspaceExportCard } from './workspace-export-card';
import { CreateWorkspaceCard, DeleteAccountCard } from './account-cards';

export function PrivacySection() {
  const t = useTranslations('Settings.privacy');
  const { canManageMembers } = useAuth();

  return (
    <section className="max-w-3xl animate-in fade-in-50 space-y-6 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} action={<HelpLink section="privacy" />} />
      {canManageMembers ? <WorkspaceExportCard /> : null}
      {canManageMembers ? <SupportAccess /> : null}
      <CreateWorkspaceCard />
      <DeleteAccountCard />
    </section>
  );
}
