'use client';
// Two-step login for the signed-in person: set up (an authenticator, or codes by email, on WhatsApp or by SMS where the
// workspace allows them), recovery codes, switching to an authenticator, confirming a new number, turning it off. Also the one page a session
// may open while its workspace requires two-step login that is not set up yet (v1.4-q; src/proxy.ts sends it here).
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { safeNextPath } from '@/lib/auth/callback';
import Link from 'next/link';
import { authFetch, createAuthClient } from '@/lib/auth/client';
import type { MfaInfo } from '@/lib/auth/mfa';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { AuthHeader } from '@/components/auth/auth-shell';

export default function MfaPage() {
  return <Suspense fallback={null}><MfaPageInner /></Suspense>;
}
function MfaPageInner() {
  const t = useTranslations('MfaPage');
  const searchParams = useSearchParams();
  const next = safeNextPath(searchParams.get('next'), '/settings');
  const [info, setInfo] = useState<MfaInfo | null>(null),
    // false for an account created through Google: a recent Google sign-in confirms setup instead.
    [passwordSet, setPasswordSet] = useState(true),
    [reauth, setReauth] = useState(false),
    [password, setPassword] = useState(''),
    [code, setCode] = useState('');
  // What is being set up now: the authenticator's secret, or codes by email, on WhatsApp or by SMS.
  const [secret, setSecret] = useState<string | null>(null),
    [codeSetup, setCodeSetup] = useState<'email' | 'whatsapp' | 'sms' | null>(null),
    [recovery, setRecovery] = useState<string[]>([]),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    authFetch('/api/auth/mfa')
      .then(async (response) => {
        if (response.status === 401) {
          // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- establish a fresh authenticated request after enrollment login
          window.location.href = `/login?next=${encodeURIComponent(next)}`;
          return;
        }
        const result = await response.json();
        if (!response.ok) throw new Error(result.error?.message);
        setInfo(result);
        setPasswordSet(result.passwordSet !== false);
      })
      .catch(() => setMessage(t('loadFailed')));
  }, [next, t]);
  const enabled = info ? info.enabled : null;
  const byEmail = info?.method === 'email';
  const byWhatsApp = info?.method === 'whatsapp';
  const bySms = info?.method === 'sms';
  const bySentCode = byEmail || byWhatsApp || bySms;
  const whatsapp = info?.whatsapp;
  const sms = info?.sms;
  // v1.4-r, v2.3-c: on codes to the phone already, and the workspace listed another number.
  const newNumber = (codeSetup === 'whatsapp' || codeSetup === 'sms') && enabled === true;
  const policy = info?.policy;
  const enforced = policy?.enforced === true && !policy.satisfied;
  const settingUp = !!secret || !!codeSetup;
  async function action(endpoint: string, payload: unknown) {
    setBusy(true);
    setMessage('');
    setReauth(false);
    try {
      const response = await authFetch(`/api/auth/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok) {
        if (result.error?.code === 'google_reauth_required') setReauth(true);
        const known = ['whatsapp', 'sms'].map((kind) => `${kind}.errors.${result.error?.code}`).find((key) => t.has(key));
        throw new Error(known ? t(known) : (result.error?.message ?? t('requestFailed')));
      }
      if (endpoint === 'mfa-enroll') {
        setCode('');
        setCodeSetup(result.method ?? null);
        setSecret(result.method ? null : result.secret);
        if (!result.method) setMessage(t('addSecret'));
      }
      const channel = result.method ?? codeSetup ?? info?.method;
      if (result.sent !== undefined)
        setMessage(channel === 'whatsapp' ? t(result.sent ? 'whatsapp.sent' : 'whatsapp.notSent')
          : channel === 'sms' ? t(result.sent ? 'sms.sent' : result.limited ? (enabled ? 'sms.limited' : 'sms.limitedSetup') : 'sms.notSent')
          : t(result.sent ? 'codeSent' : 'codeNotSent'));
      if (endpoint === 'mfa-verify') {
        const method = codeSetup ?? 'totp';
        setInfo((current) => current && {
          ...current, enabled: true, method,
          ...(current.whatsapp ? { whatsapp: { ...current.whatsapp, needsConfirmation: false } } : {}),
          ...(current.sms ? { sms: { ...current.sms, needsConfirmation: false } } : {}),
          ...(current.policy ? { policy: { ...current.policy,
            satisfied: method === 'totp' || (current.policy.allowEmail && (method !== 'sms' || current.policy.allowSms !== false)) } } : {}),
        });
        setSecret(null);
        setCodeSetup(null);
        setRecovery(result.recoveryCodes);
        setPassword('');
        setCode('');
      }
      if (endpoint === 'mfa-disable' || endpoint === 'logout-all') {
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- discard application state after every session was revoked
        window.location.href = '/login';
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }
  async function signOut() {
    setBusy(true);
    await createAuthClient().signOut();
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- discard application state with the session
    window.location.href = '/login';
  }
  const enroll = (method?: 'email' | 'whatsapp' | 'sms') =>
    action('mfa-enroll', { ...(passwordSet ? { currentPassword: password } : {}), ...(method ? { method } : {}) });
  const needsPassword = passwordSet && !password;
  const smsNumber = !sms?.phoneEnding ? t('whatsapp.askOwner') : t(sms.phoneSupported ? 'whatsapp.ending' : 'sms.notIndian', { digits: sms.phoneEnding });
  return (
    <>
      <AuthHeader title={t('title')}>
        {t('status')}{' '}
        {t(enabled === null ? 'statusLoading' : !enabled ? 'statusOff' : byEmail ? 'statusEmail' : byWhatsApp ? 'whatsapp.status' : bySms ? 'sms.status' : 'statusOn')}
      </AuthHeader>
      <div className="flex flex-col gap-4">
          {enforced && (
            <p className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm">
              {t(!enabled ? 'required' : bySms && policy.allowEmail && policy.allowSms === false ? 'sms.refused' : 'requiredApp')}
            </p>
          )}
          {message && <p role="status">{message}</p>}
          {reauth && (
            <a
              className="text-primary"
              href={`/api/auth/google/start?next=${encodeURIComponent(`/mfa?next=${encodeURIComponent(next)}`)}`}
            >
              {t('googleAgain')}
            </a>
          )}
          {recovery.length > 0 && (
            <div>
              <p>{t('recoveryIntro')}</p>
              <pre className="bg-muted mt-2 rounded p-3 whitespace-pre-wrap">
                {recovery.join('\n')}
              </pre>
              <Button
                className="mt-3 h-11 w-full text-[15px]"
                onClick={() => {
                  // A full load: until now this session could open nothing but this page.
                  if (policy?.enforced) window.location.assign(next);
                  else setRecovery([]);
                }}
              >
                {t('recoverySaved')}
              </Button>
            </div>
          )}
          {secret && (
            <div>
              <p>{t('secretTitle')}</p>
              <code className="break-all">{secret}</code>
            </div>
          )}
          {!settingUp && !passwordSet && enabled === false && (
            <p className="text-muted-foreground text-sm">{t('googleHint')}</p>
          )}
          {!settingUp && (passwordSet || enabled) && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="currentPassword">{t('currentPassword')}</Label>
              <PasswordInput
                id="currentPassword"

                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-11 px-3.5"
              />
            </div>
          )}
          {(settingUp || (enabled && !enforced)) && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="code">
                {t(secret ? 'codeApp' : codeSetup === 'email' ? 'codeEmail' : codeSetup === 'sms' ? 'sms.code' : codeSetup ? 'whatsapp.code'
                  : byEmail ? 'codeEmailOrRecovery' : byWhatsApp ? 'whatsapp.codeOrRecovery' : bySms ? 'sms.codeOrRecovery' : 'codeAppOrRecovery')}
              </Label>
              {/* The button that asked for the code is gone by then: the field takes the focus. */}
              <Input
                key={settingUp ? 'setup' : 'use'}
                id="code"
                autoFocus={settingUp}
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className="h-11 px-3.5"
              />
            </div>
          )}
          {enabled === false && !settingUp && (
            <>
              <Button className="h-11 w-full text-[15px]" disabled={busy || needsPassword} onClick={() => enroll()}>
                {t('setUpApp')}
              </Button>
              {policy?.allowEmail && policy.emailAvailable && (
                <div className="flex flex-col gap-1.5">
                  <Button className="h-11 w-full text-[15px]" variant="outline" disabled={busy || needsPassword} onClick={() => enroll('email')}>
                    {t('setUpEmail')}
                  </Button>
                  <p className="text-muted-foreground text-sm">{t('emailWeaker')}</p>
                </div>
              )}
              {whatsapp?.available && policy?.allowEmail !== false && (
                <div className="flex flex-col gap-1.5">
                  <Button className="h-11 w-full text-[15px]" variant="outline" disabled={busy || needsPassword || !whatsapp.phoneEnding} onClick={() => enroll('whatsapp')}>
                    {t('whatsapp.setUp')}
                  </Button>
                  <p className="text-muted-foreground text-sm">
                    {whatsapp.phoneEnding ? t('whatsapp.ending', { digits: whatsapp.phoneEnding }) : t('whatsapp.askOwner')}
                  </p>
                </div>
              )}
              {sms?.available && policy?.allowEmail !== false && policy?.allowSms !== false && (
                <div className="flex flex-col gap-1.5">
                  <Button className="h-11 w-full text-[15px]" variant="outline" aria-describedby="sms-number sms-weakest"
                    disabled={busy || needsPassword || !sms.phoneEnding || !sms.phoneSupported} onClick={() => enroll('sms')}>
                    {t('sms.setUp')}
                  </Button>
                  <p id="sms-number" className="text-muted-foreground text-sm">{smsNumber}</p>
                  <p id="sms-weakest" className="text-muted-foreground text-sm">{t('sms.weakest')}</p>
                </div>
              )}
            </>
          )}
          {settingUp && (
            <Button className="h-11 w-full text-[15px]"
              disabled={busy || !code}
              onClick={() => action('mfa-verify', { code: code.trim() })}
            >
              {t('verify')}
            </Button>
          )}
          {(codeSetup || (bySentCode && !secret && !enforced)) && (
            <Button className="h-11 w-full text-[15px]" variant="ghost" disabled={busy} onClick={() => action('mfa-email-send', newNumber ? { target: 'new-number' } : {})}>
              {t(codeSetup ? 'sendNewCode' : byWhatsApp ? 'whatsapp.send' : bySms ? 'sms.send' : 'emailMeACode')}
            </Button>
          )}
          {codeSetup === 'sms' && (
            <Button className="h-11 w-full text-[15px]" variant="ghost" disabled={busy} onClick={() => { setCodeSetup(null); setCode(''); setMessage(''); }}>
              {t(enabled ? 'sms.back' : 'sms.other')}
            </Button>
          )}
          {whatsapp?.needsConfirmation && whatsapp.available && whatsapp.phoneEnding && !settingUp && !enforced && recovery.length === 0 && (
            <div className="flex flex-col gap-1.5">
              <Button className="h-11 w-full text-[15px]" variant="outline" disabled={busy || needsPassword} onClick={() => enroll('whatsapp')}>
                {t('whatsapp.confirmNew')}
              </Button>
              <p className="text-muted-foreground text-sm">{t('whatsapp.ending', { digits: whatsapp.phoneEnding })}</p>
            </div>
          )}
          {sms?.needsConfirmation && sms.available && sms.phoneEnding && !settingUp && !enforced && recovery.length === 0 && (
            <div className="flex flex-col gap-1.5">
              <Button className="h-11 w-full text-[15px]" variant="outline" aria-describedby="sms-number"
                disabled={busy || needsPassword || !sms.phoneSupported} onClick={() => enroll('sms')}>
                {t('whatsapp.confirmNew')}
              </Button>
              <p id="sms-number" className="text-muted-foreground text-sm">{smsNumber}</p>
            </div>
          )}
          {bySentCode && !secret && !newNumber && recovery.length === 0 && (
            <Button className="h-11 w-full text-[15px]" variant={enforced ? 'default' : 'outline'} aria-describedby={bySms ? 'sms-weakest' : undefined}
              disabled={busy || needsPassword} onClick={() => enroll()}>
              {t('switchToApp')}
            </Button>
          )}
          {bySms && !secret && !newNumber && recovery.length === 0 && (
            <p id="sms-weakest" className="text-muted-foreground -mt-2 text-sm">{t('sms.weakest')}</p>
          )}
          {enabled && !enforced && !newNumber && (
            <Button className="h-11 w-full text-[15px]"
              variant="outline"
              disabled={busy || !password || !code}
              onClick={() =>
                action('mfa-disable', { currentPassword: password, code })
              }
            >
              {t('disable')}
            </Button>
          )}
          {enforced ? (
            <Button className="h-11 w-full text-[15px]" variant="outline" disabled={busy} onClick={signOut}>
              {t('signOut')}
            </Button>
          ) : (
            <Button className="h-11 w-full text-[15px]"
              variant="outline"
              disabled={busy}
              onClick={() => action('logout-all', {})}
            >
              {t('signOutAll')}
            </Button>
          )}
          {!policy?.enforced && (
            <Link href={enabled && recovery.length === 0 ? next : '/settings'} className="text-primary">
              {t(enabled && recovery.length === 0 && next !== '/settings' ? 'continue' : 'backToSettings')}
            </Link>
          )}
      </div>
    </>
  );
}
