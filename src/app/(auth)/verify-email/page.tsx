'use client';

// /verify-email — the emailed verify link lands on /auth/callback, which keeps the token in an
// HttpOnly cookie and 303s here. Verification also needs the password chosen at signup, so a
// stranger who signed up first with someone else's address never keeps the account
// (account pre-hijack). Not gated by the proxy: visitors here are signed out.

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { createAuthClient } from '@/lib/auth/client';
import { safeNextPath } from '@/lib/auth/callback';
import {
  AuthChecking,
  AuthError,
  AuthHeader,
} from '@/components/auth/auth-shell';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { Loader2, MailX } from 'lucide-react';

type Status = 'checking' | 'ready' | 'expired';

function VerifyEmailForm() {
  const t = useTranslations('VerifyEmailPage');
  const next = safeNextPath(useSearchParams().get('next'));
  const [status, setStatus] = useState<Status>('checking');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    createAuthClient()
      .verifyLinkValid()
      .then((valid) => {
        if (!cancelled) setStatus(valid ? 'ready' : 'expired');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    const { error } = await createAuthClient().confirmEmail(password);
    setSaving(false);
    if (!error) {
      // Full-page navigation to the sign-in page, as after a password reset.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate full reload so the proxy sees fresh cookies
      window.location.href = `/login?verified=1&next=${encodeURIComponent(next)}`;
      return;
    }
    if (error.code === 'password_mismatch') setError(t('mismatch'));
    else if (error.code === 'link_invalid') setStatus('expired');
    else if (error.code === 'rate_limited') setError(t('rateLimited'));
    else setError(t('failed'));
  };

  if (status === 'checking')
    return <AuthChecking icon={Loader2}>{t('checking')}</AuthChecking>;

  if (status === 'expired')
    return (
      <>
        <AuthHeader icon={MailX} title={t('expiredTitle')}>
          {t('expiredDesc')}
        </AuthHeader>
        <div>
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

  return (
    <>
      <AuthHeader title={t('title')}>{t('desc')}</AuthHeader>
      <div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {error && <AuthError>{error}</AuthError>}
          <div className="flex flex-col gap-2">
            <Label htmlFor="password">{t('passwordLabel')}</Label>
            <PasswordInput
              id="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="h-11 px-3.5"
            />
          </div>
          <Button
            type="submit"
            disabled={saving || !password}
            className="mt-2 h-11 w-full text-[15px]"
          >
            {saving ? t('saving') : t('submit')}
          </Button>
          <p className="text-muted-foreground text-center text-xs">
            {t('forgotHint')}
          </p>
        </form>
      </div>
    </>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense>
      <VerifyEmailForm />
    </Suspense>
  );
}
