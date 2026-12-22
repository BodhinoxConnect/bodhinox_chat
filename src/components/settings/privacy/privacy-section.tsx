'use client';

// Settings -> Privacy & access (Phase 14): workspace export (owners and admins),
// support access (owners and admins), delete workspace (owner; members see a
// pending request), leave workspace (non-owners), create another workspace and
// delete my account (everyone). The links to the policies and to report a problem are
// here because Google Play wants them inside the Android app (v2.2-a).

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { SettingsPanelHead } from '../settings-panel-head';
import { HelpLink } from '@/components/help/help-link';
import { SupportAccess } from './support-access';
import { WorkspaceExportCard } from './workspace-export-card';
import { DeleteWorkspaceCard, type LifecycleState } from './delete-workspace-card';
import { CreateWorkspaceCard, DeleteAccountCard, LeaveWorkspaceCard } from './account-cards';

export function PrivacySection() {
  const t = useTranslations('Settings.privacy');
  const tNav = useTranslations('Marketing.nav');
  const { account, isOwner, canManageMembers } = useAuth();
  const [lifecycle, setLifecycle] = useState<LifecycleState | null>(null);

  useEffect(() => {
    let live = true;
    authFetch('/api/account/deletion', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<{ lifecycle?: LifecycleState }>) : null))
      .then((body) => {
        if (live && body?.lifecycle) setLifecycle(body.lifecycle);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const workspaceName = account?.name ?? '';

  return (
    <section className="max-w-3xl animate-in fade-in-50 space-y-6 duration-200" data-support-area="settings.privacy">
      <SettingsPanelHead title={t('title')} description={t('description')} action={<HelpLink section="privacy" />} />
      {canManageMembers ? <WorkspaceExportCard /> : null}
      {canManageMembers ? <SupportAccess /> : null}
      {isOwner ? null : <LeaveWorkspaceCard workspaceName={workspaceName} />}
      <CreateWorkspaceCard />
      <DeleteWorkspaceCard workspaceName={workspaceName} isOwner={isOwner} lifecycle={lifecycle} onChange={setLifecycle} />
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
