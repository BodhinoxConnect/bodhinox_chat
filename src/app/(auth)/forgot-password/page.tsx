'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { createClient } from '@/lib/data/client';
import { AuthError, AuthHeader } from '@/components/auth/auth-shell';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ChevronLeft, CheckCircle, LoaderCircle } from 'lucide-react';

export default function ForgotPasswordPage() {
  const t = useTranslations('ForgotPasswordPage');
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const db = createClient();

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    // The emailed link returns to /auth/callback, which exchanges it
    // for a recovery session and forwards to /reset-password (issue
    // #592). db must allow this origin under Authentication →
    // URL Configuration → Redirect URLs, or it silently falls back to
    // its Site URL; see docs/auth-emails.md.
    const { error } = await db.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent('/reset-password')}`,
    });

    if (error) {
      setError(error.message);
      setLoading(false);
      return;
    }

    setSuccess(true);
    setLoading(false);
  };

  if (success) {
    return (
      <>
        <AuthHeader icon={CheckCircle} title={t('checkEmailTitle')}>
          {t.rich('checkEmailDesc', {
            email,
            strong: (chunks) => (
              <span className="text-foreground">{chunks}</span>
            ),
          })}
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
  }

  return (
    <>
      <AuthHeader title={t('title')}>{t('desc')}</AuthHeader>
      <div>
        <form onSubmit={handleReset} className="flex flex-col gap-4">
          {error && <AuthError>{error}</AuthError>}

          <div className="flex flex-col gap-2">
            <Label htmlFor="email">{t('emailLabel')}</Label>
            <Input
              id="email"
              type="email"
              placeholder={t('emailPlaceholder')}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="h-11 px-3.5"
            />
          </div>

          <Button
            type="submit"
            disabled={loading}
            className="mt-2 h-11 w-full text-[15px]"
          >
            {loading && (
              <LoaderCircle
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden
              />
            )}
            {loading ? t('sending') : t('sendLink')}
          </Button>
        </form>

        <Link
          href="/login"
          className="text-muted-foreground hover:text-foreground mt-6 flex items-center justify-center gap-2 text-sm"
        >
          <ChevronLeft className="h-4 w-4 rtl:-scale-x-100" />
          {t('backToSignIn')}
        </Link>
      </div>
    </>
  );
}
