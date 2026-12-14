'use client';

// Settings > General, the last rows of the workspace card (ManyChat's General page): clone this
// workspace, use it as a template, leave it, delete it. Leave and Delete are real; Clone and
// Template are labelled previews (no backend yet) so the page has the same rows as ManyChat's.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { LeaveWorkspaceRow } from './privacy/account-cards';
import { DeleteWorkspaceRow, type LifecycleState } from './privacy/delete-workspace-card';
import { SettingsChip } from './settings-chip';
import { SettingsRow } from './settings-row';

function PreviewRow({ title, hint, action, soon }: { title: string; hint: string; action: string; soon: string }) {
  return (
    <SettingsRow label={title} hint={hint}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled>{action}</Button>
        <SettingsChip>{soon}</SettingsChip>
      </div>
    </SettingsRow>
  );
}

export function WorkspaceActions() {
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

  const workspaceName = account?.name ?? '';
  return (
    <>
      <PreviewRow title={t('cloneTitle')} hint={t('cloneHint')} action={t('clone')} soon={t('soon')} />
      <PreviewRow title={t('templateTitle')} hint={t('templateHint')} action={t('template')} soon={t('soon')} />
      <LeaveWorkspaceRow workspaceName={workspaceName} isOwner={isOwner} />
      <DeleteWorkspaceRow workspaceName={workspaceName} isOwner={isOwner} lifecycle={lifecycle} onChange={setLifecycle} />
    </>
  );
}
