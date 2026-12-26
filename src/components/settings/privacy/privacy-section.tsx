'use client';

// Settings -> Privacy & access (Phase 14): workspace export (owners and admins),
// support access (owners and admins) and delete my account (everyone). Leave,
// Delete workspace and Add another workspace are on Settings > General.
// The links to the policies and to report a problem are here so that every member
// can find them after signing in.

import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { SettingsPanelHead } from '../settings-panel-head';
import { HelpLink } from '@/components/help/help-link';
import { SupportAccess } from './support-access';
import { WorkspaceExportCard } from './workspace-export-card';
import { DeleteAccountCard } from './account-cards';

export function PrivacySection() {
  const t = useTranslations('Settings.privacy');
  const tNav = useTranslations('Marketing.nav');
  const { canManageMembers } = useAuth();

  return (
    <section data-support-area="settings.privacy" className="animate-in fade-in-50 space-y-8 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} action={<HelpLink section="privacy" />} />
      {canManageMembers ? <WorkspaceExportCard /> : null}
      {canManageMembers ? <SupportAccess /> : null}
      <DeleteAccountCard />
      <nav className="flex flex-wrap gap-x-5 gap-y-2 text-sm" data-testid="privacy-links">
        <Link href="/privacy" className="text-primary underline underline-offset-2">{tNav('privacy')}</Link>
        <Link href="/terms" className="text-primary underline underline-offset-2">{tNav('terms')}</Link>
        <Link href="/data-deletion" className="text-primary underline underline-offset-2">{tNav('dataDeletion')}</Link>
        <Link href="/contact" className="text-primary underline underline-offset-2">{t('reportProblem')}</Link>
      </nav>
    </section>
  );
}
