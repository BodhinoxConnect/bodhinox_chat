'use client';

// Settings > General, the rows of the last card (ManyChat's General page): leave the workspace,
// delete it. The caller wraps them in their own SettingsGroup at the bottom of the page.

import { useEffect, useState } from 'react';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { LeaveWorkspaceRow } from './privacy/account-cards';
import { DeleteWorkspaceRow, type LifecycleState } from './privacy/delete-workspace-card';

export function WorkspaceActions({ name }: { name?: string } = {}) {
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
      <LeaveWorkspaceRow workspaceName={workspaceName} isOwner={isOwner} />
      <DeleteWorkspaceRow workspaceName={workspaceName} isOwner={isOwner} lifecycle={lifecycle} onChange={setLifecycle} />
    </>
  );
}
