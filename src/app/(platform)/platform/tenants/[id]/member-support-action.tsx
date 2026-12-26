'use client';

// Workspace > Team, super admins only: a support action on one member, with a reason. It signs them out.
//   resetTwoStep (v1.4-q): removes the two-step login of a member who lost their authenticator or mailbox.
//   removeCustomRole (v3.2-a): ends a custom role that locked a member out, after the owner's written request
//     (docs/runbooks/custom-role-lockout.md); they keep the lower role underneath.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { platformApi, useErrorText } from '../../../_components/platform-api';

const ERRORS = ['invalid', 'not_member', 'rate_limited'] as const;

const ADDRESS = { resetTwoStep: 'mfa-reset', removeCustomRole: 'custom-role' } as const;

export function MemberSupportAction({ action, accountId, userId, name }: { action: keyof typeof ADDRESS; accountId: string; userId: string; name: string }) {
  const t = useTranslations(`Platform.workspace.team.${action}`);
  const errorText = useErrorText();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { changed } = await platformApi<{ changed: boolean }>(`/api/platform/tenants/${encodeURIComponent(accountId)}/members/${ADDRESS[action]}`, {
        body: { userId, reason: reason.trim() },
      });
      toast.success(t(changed ? 'done' : 'none'));
      setOpen(false);
      setReason('');
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button type="button" variant="link" size="sm" className="h-auto min-h-11 px-0 text-xs sm:min-h-8 pointer-coarse:min-h-11" aria-label={t('buttonNamed', { name })}
        onClick={() => { setError(null); setOpen(true); }}>
        {t('button')}
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{t('title', { name })}</DialogTitle>
              <DialogDescription>{t('body')}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${action}-reason`}>{t('reason')}</Label>
              <Textarea id={`${action}-reason`} required minLength={10} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>{t('cancel')}</Button>
              <Button type="submit" variant="destructive" disabled={busy || reason.trim().length < 10}>{t('button')}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
