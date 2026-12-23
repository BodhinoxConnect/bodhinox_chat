'use client';

// "Add another workspace": starts a separate workspace the user owns and moves the session into it.
// A row whose button opens the same dialog as the account menu and /workspaces (components/workspaces/create-workspace.tsx).
// Mounted on Settings > General.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { CirclePlus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { CreateWorkspaceDialog } from '@/components/workspaces/create-workspace';
import { SettingsGroup } from './settings-row';

export function AddWorkspaceCard() {
  const t = useTranslations('Settings.privacy.create');
  const [open, setOpen] = useState(false);
  return (
    <>
      <SettingsGroup icon={CirclePlus} title={t('title')} footer={t('description')}
        action={<Button type="button" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => setOpen(true)}>{t('submit')}</Button>} />
      <CreateWorkspaceDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
