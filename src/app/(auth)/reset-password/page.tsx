'use client';

// ============================================================
// /reset-password — the form the password-reset email leads to.
//
// The emailed link lands on /auth/callback, which exchanges it for a
// session and 303s here. So on arrival the visitor either has a
// recovery session (show the form) or doesn't (the link was spent,
// expired, or opened in a browser without the PKCE verifier cookie —
// say so, with a way to request a new one). Bouncing to /login with
// no explanation was the locked-out experience issue #592 describes.
//
// Not gated by the middleware on purpose: the "expired" state must be
// reachable signed-out, and a signed-in visitor must not be redirected
// away from the very page they need.
// ============================================================

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { createClient } from '@/lib/data/client';
import { authFetch } from '@/lib/auth/client';
import {
  AuthChecking,
  AuthError,
  AuthHeader,
} from '@/components/auth/auth-shell';
import { codeNoteKey } from '@/lib/auth/code-note';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { PasswordRequirements } from '@/components/auth/password-requirements';
import {
  MIN_PASSWORD_LENGTH,
  meetsPasswordRequirements,
} from '@/lib/auth/password-policy';
import { Label } from '@/components/ui/label';
import { CheckCircle, Loader2, MailX } from 'lucide-react';

type Status = 'checking' | 'ready' | 'expired' | 'done';

export default function ResetPasswordPage() {
  const t = useTranslations('ResetPasswordPage');
  const tLogin = useTranslations('LoginPage');
  const tSms = useTranslations('MfaPage.sms');
  const db = createClient();

  const [status, setStatus] = useState<Status>('checking');
  const [password, setPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  // v1.4-r: the second step is a code on WhatsApp, which this form asked for; whether one is on its way.
  const [codeNote, setCodeNote] = useState<ReturnType<typeof codeNoteKey> | null>(null);
  const [bySms, setBySms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // The callback wrote the session cookies server-side; the browser
    // client reads them here. No user → the link didn't yield a session.
    authFetch('/api/auth/recovery')
      .then((response) => response.json())
      .then(({ valid }) => {
        if (!cancelled) setStatus(valid ? 'ready' : 'expired');
      })
      .catch(() => {
        if (!cancelled) setStatus('expired');
      });
    return () => {
      cancelled = true;
    };
  }, [db]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submit(mfaCode);
  };
  const submit = async (code: string) => {
    setError(null);

    if (password !== confirmPassword) {
      setError(t('passwordsMismatch'));
      return;
    }
    // Same floor as /signup.
    if (!meetsPasswordRequirements(password)) {
      setError(t('passwordTooShort'));
      return;
    }

    setSaving(true);
    const { error } = await db.auth.recoverPassword(
      password,
      code || undefined
    );
    setSaving(false);

    if (error) {
      if (error.code === 'mfa_required' && error.method) {
        setCodeNote(codeNoteKey(error.method, error.sent, error.limited));
        setBySms(error.method === 'sms');
      } else setError(error.message);
      return;
    }
    setStatus('done');
  };

  if (status === 'checking') {
    return <AuthChecking icon={Loader2}>{t('checking')}</AuthChecking>;
  }

  if (status === 'expired') {
    return (
      <>
        <AuthHeader icon={MailX} title={t('expiredTitle')}>
          {t('expiredDesc')}
        </AuthHeader>
        <div className="flex flex-col gap-3">
          <Link
            href="/forgot-password"
            className={cn(buttonVariants(), 'h-11 w-full text-[15px]')}
          >
            {t('requestNewLink')}
          </Link>
          <Link
            href="/login"
            className={cn(
              buttonVariants({ variant: 'outline' }),
              'h-11 w-full text-[15px]'
            )}
          >
            {t('backToSignIn')}
          </Link>
        </div>
      </>
    );
  }

  if (status === 'done') {
    return (
      <>
        <AuthHeader icon={CheckCircle} title={t('successTitle')}>
          {/* Reached only by a click in the browser, so the address can be read here. */}
          {new URLSearchParams(window.location.search).get('from') === 'app'
            ? tLogin('backToApp')
            : t('successDesc')}
        </AuthHeader>
        <div>
          <Button
            className="h-11 w-full text-[15px]"
            onClick={() => {
              // Full-page navigation, like /login: the middleware
              // gating /dashboard must see the session cookies on a
              // fresh top-level request, which a soft router.push
              // can race (issue #365).
              // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate full reload so the auth cookies reach the middleware
              window.location.href = '/login';
            }}
          >
            Sign in with your new password
          </Button>
        </div>
      </>
    );
  }

  return (
    <>
      <AuthHeader title={t('title')} />
      <div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {error && <AuthError>{error}</AuthError>}

          <div className="flex flex-col gap-2">
            <Label htmlFor="password">{t('passwordLabel')}</Label>
            <PasswordInput
              id="password"
              minLength={MIN_PASSWORD_LENGTH}
              aria-describedby="password-requirements"

              autoComplete="new-password"
              placeholder={t('passwordPlaceholder')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="h-11 px-3.5"
            />
            <PasswordRequirements id="password-requirements" />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="confirmPassword">{t('confirmPasswordLabel')}</Label>
            <PasswordInput
              id="confirmPassword"

              autoComplete="new-password"
              placeholder={t('confirmPasswordPlaceholder')}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              className="h-11 px-3.5"
            />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="mfaCode">
              {bySms ? tSms('codeOrRecovery') : 'Authenticator or recovery code (if enabled)'}
            </Label>
            <Input
              id="mfaCode"
              autoComplete="one-time-code"
              value={mfaCode}
              onChange={(e) => setMfaCode(e.target.value)}
              className="h-11 px-3.5"
            />
            {codeNote && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p role="status" className="text-muted-foreground text-sm">{tLogin(codeNote)}</p>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => {
                    // The link and the new password alone ask for a new code.
                    setMfaCode('');
                    void submit('');
                  }}
                >
                  {tLogin('sendNewCode')}
                </Button>
              </div>
            )}
          </div>

          <Button
            type="submit"
            disabled={saving}
            className="mt-2 h-11 w-full text-[15px]"
          >
            {saving ? t('saving') : t('submit')}
          </Button>
        </form>
      </div>
    </>
  );
}
