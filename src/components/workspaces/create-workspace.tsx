'use client';

// "Create workspace": the one form behind Settings -> Privacy's card, the account menu and the
// /workspaces page. POST /api/account/workspaces creates it and moves a cookie session into it, so
// on success the app loads in full at the new workspace's Channels settings to connect WhatsApp
// and Instagram straight away. Validation and error texts are the server's, as before.

import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { SettingsGroup, SettingsRow } from '@/components/settings/settings-row';
import { sendJson, useActionError } from '@/components/settings/privacy/step-up';
import { CHANNELS_SETTINGS_PATH } from '@/lib/channels/routes';

/** The request body: the name as typed (the server trims and checks it), the link name only when given. */
export function createWorkspaceBody(name: string, slug: string): { name: string; slug?: string } {
  const link = slug.trim().toLowerCase();
  return { name, ...(link ? { slug: link } : {}) };
}

export function useCreateWorkspace() {
  const errorText = useActionError();
  const [name, setName] = useState('');
  // Optional link name (/w/<slug>); the server generates one from the name when it is empty.
  const [slug, setSlug] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    const result = await sendJson('/api/account/workspaces', 'POST', createWorkspaceBody(name, slug));
    if (!result.ok) {
      setBusy(false);
      setError(errorText(result));
      return;
    }
    // The session is already in the new workspace (cookie): load it in full, at its channels.
    window.location.assign(CHANNELS_SETTINGS_PATH);
  };

  return { name, setName, slug, setSlug, busy, error, canSubmit: !busy && !!name.trim(), create };
}

export type CreateWorkspaceForm = ReturnType<typeof useCreateWorkspace>;

/** The name and link name rows. Place inside a SettingsGroup. */
export function CreateWorkspaceFields({ form, idPrefix }: { form: CreateWorkspaceForm; idPrefix: string }) {
  const t = useTranslations('Settings.privacy.create');
  return (
    <>
      <SettingsRow label={t('name')} htmlFor={`${idPrefix}-name`} error={form.error}>
        <Input id={`${idPrefix}-name`} value={form.name} maxLength={100} onChange={(e) => form.setName(e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t('slug')} hint={t('slugHint')} htmlFor={`${idPrefix}-slug`}>
        <Input id={`${idPrefix}-slug`} value={form.slug} maxLength={32} autoCapitalize="none" autoCorrect="off" spellCheck={false}
          onChange={(e) => form.setSlug(e.target.value)} />
      </SettingsRow>
    </>
  );
}

/** The submit button, with the spinner while it works. */
export function CreateWorkspaceSubmit({ form, className, type = 'button', variant }: { form: CreateWorkspaceForm; className?: string; type?: 'button' | 'submit'; variant?: 'default' | 'outline' }) {
  const t = useTranslations('Settings.privacy.create');
  return (
    <Button type={type} variant={variant} size="sm" className={className} onClick={type === 'button' ? () => void form.create() : undefined} disabled={!form.canSubmit}>
      {form.busy ? <Loader2 className="size-4 animate-spin" /> : null}
      {t('submit')}
    </Button>
  );
}

/** The dialog the account menu and /workspaces open. Mounted only while open, so it starts empty each time. */
export function CreateWorkspaceDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <CreateWorkspaceDialogBody onOpenChange={onOpenChange} /> : null}
    </Dialog>
  );
}

function CreateWorkspaceDialogBody({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('Settings.privacy.create');
  const tw = useTranslations('Workspaces');
  const form = useCreateWorkspace();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void form.create();
  };
  return (
    <DialogContent className="sm:max-w-lg" data-testid="create-workspace-dialog">
      <form onSubmit={submit} className="grid gap-4" data-support-area="workspaces.create">
        <DialogHeader>
          <DialogTitle>{tw('create')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <SettingsGroup>
          <CreateWorkspaceFields form={form} idPrefix="create-workspace-dialog" />
        </SettingsGroup>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={form.busy} onClick={() => onOpenChange(false)}>
            {tw('cancel')}
          </Button>
          <CreateWorkspaceSubmit form={form} type="submit" className="min-h-11 sm:min-h-8" />
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
