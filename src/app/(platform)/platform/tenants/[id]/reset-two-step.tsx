'use client';

// Workspace > Team, super admins only (v1.4-q): removes the two-step login of a member who lost their authenticator
// or mailbox. POST /api/platform/tenants/:id/members/mfa-reset with a reason; it signs them out everywhere.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { platformApi, useErrorText } from '../../../_components/platform-api';

const ERRORS = ['invalid', 'not_member', 'rate_limited'] as const;

export function ResetTwoStep({ accountId, userId, name }: { accountId: string; userId: string; name: string }) {
  const t = useTranslations('Platform.workspace.team.resetTwoStep');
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
      const { changed } = await platformApi<{ changed: boolean }>(`/api/platform/tenants/${encodeURIComponent(accountId)}/members/mfa-reset`, {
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
      <Button type="button" variant="link" size="sm" className="h-auto px-0 text-xs" aria-label={t('buttonNamed', { name })}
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
              <Label htmlFor="reset-two-step-reason">{t('reason')}</Label>
              <Textarea id="reset-two-step-reason" required minLength={10} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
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
