'use client';

// Settings -> Privacy & access: create another workspace and delete my account. Leave
// workspace is a row of Settings -> General (LeaveWorkspaceRow, below). Leaving and creating
// move the session to the other workspace and reload the app there (creating opens its
// Channels settings); deleting the account signs out.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { CreateWorkspaceFields, CreateWorkspaceSubmit, useCreateWorkspace } from '@/components/workspaces/create-workspace';
import { GroupError, StepUpFields, sendJson, useActionError, useMfaState } from './step-up';
import { SettingsGroup, SettingsRow } from '../settings-row';

const reloadInto = (path: string) => window.location.assign(path);

/** The Leave row of Settings > General. An owner cannot leave: the row says to transfer ownership first. */
export function LeaveWorkspaceRow({ workspaceName, isOwner }: { workspaceName: string; isOwner: boolean }) {
  const t = useTranslations('Settings.privacy.leave');
  const errorText = useActionError();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const leave = async () => {
    const ok = await confirm({
      title: t('title'),
      body: t('description', { name: workspaceName }),
      confirmLabel: t('confirm'),
      cancelLabel: t('back'),
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    const result = await sendJson('/api/account/leave', 'POST', {});
    if (!result.ok) {
      setBusy(false);
      setError(errorText(result));
      return;
    }
    reloadInto('/dashboard');
  };

  return (
    <>
      <SettingsRow label={t('title')} hint={isOwner ? t('ownerHint') : t('description', { name: workspaceName })}>
        <div className="flex">
          <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled={isOwner || busy} onClick={() => void leave()}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
            {t('start')}
          </Button>
        </div>
      </SettingsRow>
      <GroupError error={error} />
    </>
  );
}

export function CreateWorkspaceCard() {
  const t = useTranslations('Settings.privacy.create');
  // The same form as the account menu's and /workspaces' dialog (components/workspaces/create-workspace.tsx).
  const form = useCreateWorkspace();
  return (
    <SettingsGroup title={t('title')} footer={t('description')} actionAt="row" action={<CreateWorkspaceSubmit form={form} className="min-h-11 sm:min-h-8" />}>
      <CreateWorkspaceFields form={form} idPrefix="create-workspace" />
    </SettingsGroup>
  );
}

export function DeleteAccountCard() {
  const t = useTranslations('Settings.privacy.deleteAccount');
  const errorText = useActionError();
  const mfa = useMfaState();
  const [open, setOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyword = t('keyword');

  const submit = async () => {
    setBusy(true);
    setError(null);
    const result = await sendJson('/api/auth/account-delete', 'POST', {
      ...(password ? { currentPassword: password } : {}),
      ...(code ? { mfaCode: code } : {}),
    });
    if (!result.ok) {
      setBusy(false);
      setError(errorText(result));
      return;
    }
    reloadInto('/login');
  };

  return (
    <SettingsGroup title={t('title')} footer={t('description')}>
      <GroupedListRow destructive title={t('start')} onClick={() => setOpen(true)} />
      {!open ? <GroupError error={error} /> : null}
      <Sheet open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <SheetContent size="md" className="gap-4 overflow-y-auto">
          <SheetHeader className="pr-12">
            <SheetTitle>{t('title')}</SheetTitle>
            <SheetDescription>{t('description')}</SheetDescription>
          </SheetHeader>
          <div className="space-y-4 px-4">
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              <li>{t('effects.ownership')}</li>
              <li>{t('effects.soleWorkspaces')}</li>
              <li>{t('effects.identity')}</li>
            </ul>
            <SettingsGroup>
              <SettingsRow label={t('typeKeyword', { keyword })} htmlFor="delete-account-confirm">
                <Input id="delete-account-confirm" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoComplete="off" />
              </SettingsRow>
              <StepUpFields
                idPrefix="delete-account"
                mfa={mfa}
                identity
                password={password}
                onPassword={setPassword}
                code={code}
                onCode={setCode}
              />
              <GroupError error={error} />
            </SettingsGroup>
          </div>
          <SheetFooter>
            <Button variant="destructive" className="min-h-11" onClick={submit} disabled={busy || confirmText.trim() !== keyword}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : null}
              {t('confirm')}
            </Button>
            <Button variant="ghost" className="min-h-11" onClick={() => setOpen(false)} disabled={busy}>{t('back')}</Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </SettingsGroup>
  );
}
