'use client';

// Settings > General, the last rows of the workspace card (ManyChat's General page): clone this
// workspace, use it as a template, leave it, delete it. Leave and Delete are real; Clone and
// Template are labelled previews (no backend yet) so the page has the same rows as ManyChat's.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { LeaveWorkspaceRow } from './privacy/account-cards';
import { DeleteWorkspaceRow, type LifecycleState } from './privacy/delete-workspace-card';
import { SoonRow } from './soon-groups';

export function WorkspaceActions({ name }: { name?: string } = {}) {
  const t = useTranslations('SettingsRedesign.workspace.actions');
  const { account, isOwner } = useAuth();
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

  const workspaceName = name || account?.name || '';
  return (
    <>
      <SoonRow title={t('cloneTitle')} hint={t('cloneHint')} action={t('clone')} />
      <SoonRow title={t('templateTitle')} hint={t('templateHint')} action={t('template')} />
      <LeaveWorkspaceRow workspaceName={workspaceName} isOwner={isOwner} />
      <DeleteWorkspaceRow workspaceName={workspaceName} isOwner={isOwner} lifecycle={lifecycle} onChange={setLifecycle} />
    </>
  );
}
