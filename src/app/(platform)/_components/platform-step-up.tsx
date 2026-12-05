'use client';

// The step-up dialog over the console page: when a call is refused because this session's MFA
// confirmation aged out (platform-api.ts), it asks for an authenticator or recovery code here, then
// the call runs again. The page underneath stays as it was, with anything the admin typed. With no
// verified factor ('enroll') it explains where to set one up; the refused call then fails as usual.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { setStepUpHandler, type StepUpKind } from './platform-api';

export function PlatformStepUp() {
  const t = useTranslations('Platform.gate');
  const [request, setRequest] = useState<{ kind: StepUpKind; resolve: (ok: boolean) => void } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setStepUpHandler((kind) => new Promise<boolean>((resolve) => {
    setCode('');
    setError(null);
    setRequest({ kind, resolve });
  })), []);

  const finish = (ok: boolean) => {
    request?.resolve(ok);
    setRequest(null);
  };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await authFetch('/api/auth/mfa-step-up', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code.trim() }),
      });
      if (!response.ok) {
        setError(t('invalidCode'));
        return;
      }
      setCode('');
      finish(true);
    } catch {
      setError(t('invalidCode'));
    } finally {
      setBusy(false);
    }
  }

  const enroll = request?.kind === 'enroll';
  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open && !busy) finish(false); }}>
      <DialogContent className="sm:max-w-md" data-testid="platform-step-up">
        <DialogHeader>
          <DialogTitle>{enroll ? t('enrollTitle') : t('stepUpTitle')}</DialogTitle>
          <DialogDescription>{enroll ? t('enrollBody') : t('stepUpMidVisit')}</DialogDescription>
        </DialogHeader>
        {enroll ? (
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => finish(false)}>{t('cancel')}</Button>
            <Link href="/settings?tab=security" target="_blank" rel="noopener" className={buttonVariants({ variant: 'default' })}>
              {t('enrollAction')}
            </Link>
          </DialogFooter>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="platform-step-up-dialog-code">{t('codeLabel')}</Label>
              <Input id="platform-step-up-dialog-code" autoComplete="one-time-code" inputMode="text" required maxLength={100} autoFocus
                value={code} onChange={(e) => setCode(e.target.value)} />
            </div>
            {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => finish(false)}>{t('cancel')}</Button>
              <Button type="submit" disabled={busy || code.trim().length === 0}>{t('confirm')}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
