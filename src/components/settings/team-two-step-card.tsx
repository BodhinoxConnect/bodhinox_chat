'use client';

// Settings > Login & security, for admins and owners (v1.4-q, MFA_TEAM_ENFORCEMENT_ENABLED and its build-time
// mirror): the rule "Require two-step login for everyone" (the owner changes it) and who has set it up.
import { useEffect, useState } from 'react';
import { UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { MemberMfa, MfaMethod, MfaRule, SavedMfaRule } from '@/lib/auth/mfa-policy';
import { smsCodesUiEnabled } from '@/lib/auth/mfa-sms-config';
import { whatsappCodesUiEnabled } from '@/lib/auth/mfa-whatsapp-config';
import { useFormatter } from '@/lib/format/use-formatter';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';
import { EmailCodeButton } from './email-code-button';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow } from './settings-row';

type State = SavedMfaRule & { emailAvailable: boolean; ownerMethod: MfaMethod | null; members: MemberMfa[] };
const URL = '/api/account/security/mfa';
const METHOD_LABEL = { totp: 'methodApp', email: 'methodEmail', whatsapp: 'badgeWhatsApp', sms: 'methodSms' } as const;

export function TeamTwoStepCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('Settings.security.teamTwoStep');
  const tRoles = useTranslations('Settings.roles');
  const tSms = useTranslations('MfaPage.sms');
  const format = useFormatter();
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);
  const [enrolFirst, setEnrolFirst] = useState(false);
  // A looser rule waiting for the owner's code.
  const [pending, setPending] = useState<MfaRule | null>(null);
  const [code, setCode] = useState('');

  useEffect(() => {
    let live = true;
    authFetch(URL, { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      // Unknown state: the card stays hidden rather than showing a wrong switch.
      .then((answer) => { if (live && answer) setState(answer as State); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  const save = async (rule: MfaRule, mfaCode?: string) => {
    setSaving(true);
    setEnrolFirst(false);
    try {
      const response = await authFetch(URL, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...rule, ...(mfaCode ? { mfaCode } : {}) }),
      });
      const answer = await response.json().catch(() => null);
      if (response.ok) {
        setState(answer as State);
        setPending(null);
        setCode('');
        toast.success(t('saved'));
        return;
      }
      const failure = answer?.error?.code;
      if (failure === 'owner_mfa_required') setEnrolFirst(true);
      else if (failure === 'mfa_required') setPending(rule);
      else toast.error(t(failure === 'mfa_invalid' ? 'codeInvalid' : failure === 'rate_limited' ? 'tooMany' : 'failed'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setSaving(false);
    }
  };

  if (!state) return null;
  const { requireMfa, allowEmail, allowSms } = state;
  const smsUi = smsCodesUiEnabled();
  const description = t(smsUi ? 'descriptionSent' : 'description');
  const grace = state.graceEndsAt ? new Date(state.graceEndsAt) : null;
  const graceText = grace && t(grace.getTime() > Date.now() ? 'graceUntil' : 'inForceSince', { date: format.dateTime(grace, { dateStyle: 'medium' }) });
  return (
    <SettingsGroup icon={UsersRound} title={t('title')} footer={canEdit ? description : `${description} ${t('readOnly')}`} testId="team-two-step">
      <SettingsRow label={t('require')} hint={graceText} htmlFor="require-two-step">
        <Switch id="require-two-step" checked={requireMfa} disabled={!canEdit || saving}
          onCheckedChange={(next) => void save({ requireMfa: next, allowEmail })} />
      </SettingsRow>
      <SettingsRow label={t(smsUi ? 'appOnlyNoSentCodes' : whatsappCodesUiEnabled() ? 'appOnlyNoCodes' : 'appOnly')} hint={t(smsUi ? 'appOnlyHintSent' : 'appOnlyHint')} htmlFor="two-step-app-only">
        <Switch id="two-step-app-only" checked={!allowEmail} disabled={!canEdit || saving}
          onCheckedChange={(next) => void save({ requireMfa, allowEmail: !next })} />
      </SettingsRow>
      {/* v2.3-c. "Authenticator app only" refuses SMS already. A change of the other two switches leaves this one as it is. */}
      {smsUi && allowEmail && (
        <SettingsRow label={t('allowSms')} hint={t('allowSmsHint')} htmlFor="two-step-allow-sms">
          <Switch id="two-step-allow-sms" checked={allowSms} disabled={!canEdit || saving}
            onCheckedChange={(next) => void save({ requireMfa, allowEmail, allowSms: next })} />
        </SettingsRow>
      )}
      {enrolFirst && (
        <SettingsBlock className="py-3">
          <p role="alert" className="text-sm">
            {t('enrolFirst')} <Link href="/mfa?next=/settings" className="text-primary underline">{t('setUp')}</Link>
          </p>
        </SettingsBlock>
      )}
      {pending && (
        <SettingsRow label={state.ownerMethod === 'sms' ? tSms('codeOrRecovery') : t('codeLabel')} htmlFor="team-two-step-code">
          <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); void save(pending, code.trim()); }}>
            <Input id="team-two-step-code" autoComplete="one-time-code" autoFocus value={code} maxLength={100} onChange={(event) => setCode(event.target.value)} />
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => { setPending(null); setCode(''); }}>{t('cancel')}</Button>
            <Button type="submit" size="sm" disabled={saving || !code.trim()}>{t('confirm')}</Button>
          </form>
          <EmailCodeButton />
        </SettingsRow>
      )}
      {state.members.map((member) => (
        <div key={member.userId} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-3 px-4 py-2.5')}>
          <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold', avatarTone(member.name || member.email || ''))}>{initials(member.name || member.email || '')}</span>
          <p className="min-w-0 flex-1 truncate text-sm font-medium">
            <Bdi>{member.name || member.email}</Bdi>
            <span className="text-muted-foreground ms-2 text-xs font-normal">{tRoles(member.role)}</span>
          </p>
          <Badge variant={member.method ? 'secondary' : 'outline'}>{t(member.method ? METHOD_LABEL[member.method] : 'methodNone')}</Badge>
        </div>
      ))}
    </SettingsGroup>
  );
}
