'use client';

// Settings > Team (v1.4-r and v2.3-c, under the build variables NEXT_PUBLIC_MFA_WHATSAPP_CODE_ENABLED and
// NEXT_PUBLIC_MFA_SMS_CODE_ENABLED): the number a member may use for sign-in codes on WhatsApp or by SMS. It does nothing until the member confirms it on /mfa. The server
// (/api/account/members/:id/login-phone) re-checks the role, the caller's password and their second step.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import type { MemberPhone } from '@/lib/auth/member-phones';
import { smsCodesUiEnabled } from '@/lib/auth/mfa-sms-config';
import { whatsappCodesUiEnabled } from '@/lib/auth/mfa-whatsapp-config';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { sendJson, StepUpFields, useActionError, useMfaState } from './privacy/step-up';
import { SettingsGroup, SettingsRow } from './settings-row';

interface Props {
  member: { user_id: string; name: string };
  onClose: () => void;
}

export function MemberLoginPhoneDialog({ member, onClose }: Props) {
  const t = useTranslations('Settings.members.loginPhone');
  const errorText = useActionError();
  const confirm = useConfirm();
  const mfa = useMfaState();
  const url = `/api/account/members/${member.user_id}/login-phone`;
  const [saved, setSaved] = useState<MemberPhone | null>(null);
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void sendJson<MemberPhone>(url, 'GET').then((result) => {
      if (!live) return;
      if (result.data) {
        setSaved(result.data);
        setPhone(result.data.phone ?? '');
      } else setError(t('loadFailed'));
    });
    return () => { live = false; };
  }, [url, t]);

  const inUse = !!saved?.usesWhatsApp || !!saved?.usesSms;
  const bySms = smsCodesUiEnabled();

  async function save(next: string | null) {
    if (next === null && !(await confirm({
      title: t('removeTitle', { name: member.name }),
      body: t(inUse ? 'removeInUse' : 'removeBody', { name: member.name }),
      confirmLabel: t('remove'),
      cancelLabel: t('cancel'),
      destructive: true,
    }))) return;
    setBusy(true);
    setError(null);
    const result = await sendJson<MemberPhone>(url, 'PUT', {
      phone: next,
      ...(password ? { currentPassword: password } : {}),
      ...(code ? { mfaCode: code } : {}),
    });
    setBusy(false);
    // A code works once, whatever the answer was.
    setCode('');
    if (!result.ok) {
      setError(errorText(result));
      return;
    }
    toast.success(t(next === null ? 'removedToast' : 'savedToast', { name: member.name }));
    onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void save(phone.trim()); }}>
          <DialogHeader>
            <DialogTitle>{t('title', { name: member.name })}</DialogTitle>
            <DialogDescription>{t(!bySms ? 'description' : whatsappCodesUiEnabled() ? 'descriptionBoth' : 'descriptionSms', { name: member.name })}</DialogDescription>
          </DialogHeader>
          <SettingsGroup>
            <SettingsRow label={t('phone')} hint={t(bySms ? 'hintSms' : 'hint')} htmlFor="login-phone">
              <Input id="login-phone" type="tel" autoComplete="off" maxLength={32} dir="ltr" value={phone} disabled={!saved}
                onChange={(event) => setPhone(event.target.value)} />
            </SettingsRow>
            {saved && (
              <SettingsRow label={t('status')}>
                <span className="text-sm" data-testid="login-phone-status">{t(`status_${saved.status}`, { name: member.name })}</span>
              </SettingsRow>
            )}
            <StepUpFields idPrefix="login-phone" mfa={mfa} identity password={password} onPassword={setPassword} code={code} onCode={setCode} />
          </SettingsGroup>
          {mfa?.enabled && <p className="text-xs text-muted-foreground">{t('codeCovers')}</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            {/* Without a listed number too: someone who left and came back can still use one confirmed here. */}
            {(saved?.phone || inUse) && (
              <Button type="button" variant="destructive" disabled={busy} onClick={() => void save(null)}>{t('remove')}</Button>
            )}
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
            <Button type="submit" disabled={busy || !saved || !phone.trim() || phone.trim() === saved.phone}>{t('save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
