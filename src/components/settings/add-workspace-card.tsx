'use client';

// "Add another workspace": starts a separate workspace the user owns and moves the session into it.
// The same form as the account menu's and /workspaces' dialog (components/workspaces/create-workspace.tsx).
// Mounted on Settings > General.

import { useTranslations } from 'next-intl';
import { CirclePlus } from 'lucide-react';

import { CreateWorkspaceFields, CreateWorkspaceSubmit, useCreateWorkspace } from '@/components/workspaces/create-workspace';
import { SettingsGroup } from './settings-row';

export function AddWorkspaceCard() {
  const t = useTranslations('Settings.privacy.create');
  const form = useCreateWorkspace();
  return (
    <SettingsGroup icon={CirclePlus} title={t('title')} footer={t('description')} actionAt="row" action={<CreateWorkspaceSubmit form={form} variant="outline" className="min-h-11 sm:min-h-8" />}>
      <CreateWorkspaceFields form={form} idPrefix="create-workspace" />
    </SettingsGroup>
  );
}
