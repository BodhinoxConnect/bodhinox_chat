'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { codeNoteKey } from '@/lib/auth/code-note';
import { createClient } from '@/lib/data/client';
import { PHONE_APP_NEXT_PATH, postLoginPath } from '@/lib/auth/callback';
import { workspaceLinkSlug } from '@/lib/account/slug';
import { GoogleSignIn } from '@/components/auth/google-sign-in';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { LoaderCircle, UsersRound } from 'lucide-react';

// `useSearchParams` opts the component out of static prerendering
// unless it sits under a Suspense boundary. We split the form into
// a child component so the outer page can prerender the chrome
// (brand side, logo) while the form hydrates with the query
// string on the client.
export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginPageInner />
    </Suspense>
  );
}

function LoginPageInner() {
  const searchParams = useSearchParams();
  // Forwarded from `/join/<token>` when the visitor already has an
  // account. After a successful sign-in we send them to the join
  // page to accept rather than to /dashboard.
  const inviteToken = searchParams.get('invite');
  const t = useTranslations('LoginPage');
  const tSms = useTranslations('MfaPage.sms');
  // Set by /auth/callback when an emailed link (confirmation, password
  // reset) could not be turned into a session — see src/lib/auth/callback.ts.
  const linkError = searchParams.get('error');
  const linkErrorMessage =
    linkError === 'link_expired'
      ? t('linkExpired')
      : linkError === 'link_invalid'
        ? t('linkInvalid')
        : linkError === 'device_approval_required'
          ? t('deviceApprovalRequired')
          : linkError === 'ip_not_allowed'
            ? t('ipNotAllowed')
            : null;
  // Arriving from a workspace link (/w/<slug>): name the link back, from the URL only. The page
  // never looks the workspace up, so it reveals neither its name nor whether it exists.
  const linkSlug = inviteToken
    ? null
    : workspaceLinkSlug(searchParams.get('next'));

  // The email was just verified from a link the phone app asked for.
  const backToApp =
    searchParams.get('verified') === '1' &&
    searchParams.get('next') === PHONE_APP_NEXT_PATH;

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // The code field appears only once the server says this account has two-step sign-in.
  const [mfaCode, setMfaCode] = useState('');
  const [needsMfa, setNeedsMfa] = useState(false);
  // v1.4-q, v1.4-r, v2.3-c: the second step is a code by email, on WhatsApp or by SMS; the line that says whether one is on its way.
  const [codeNote, setCodeNote] = useState<ReturnType<typeof codeNoteKey> | null>(null);
  const [bySms, setBySms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unverified, setUnverified] = useState(false);
  const [loading, setLoading] = useState(false);
  const db = createClient();

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    await signIn(mfaCode);
  };
  const signIn = async (code: string) => {
    setError(null);
    setUnverified(false);
    setLoading(true);

    const { error, data } = await db.auth.signInWithPassword({
      email,
      password,
      mfaCode: code || undefined,
    });

    if (error) {
      // First attempt without a code: reveal the field instead of showing an error.
      const sentCode = error.code === 'mfa_required' && !!error.method;
      const askForCode = error.code === 'mfa_required' && (sentCode || !needsMfa);
      if (error.code === 'mfa_required') setNeedsMfa(true);
      if (sentCode) {
        setCodeNote(codeNoteKey(error.method, error.sent, error.limited));
        setBySms(error.method === 'sms');
      }
      setError(askForCode ? null : error.code === 'device_approval_required' ? t('deviceApprovalRequired')
        : error.code === 'ip_not_allowed' ? t('ipNotAllowed') : error.message);
      setUnverified(error.code === 'email_unverified');
      setLoading(false);
      return;
    }

    // Full-page navigation (not router.push) so the browser issues a
    // fresh top-level request that carries the just-written db
    // auth cookies to the middleware gating /dashboard. A soft
    // client-side navigation can reach the protected route before the
    // server observes the new session, so the middleware bounces it
    // back to /login — which looks like the page "just refreshing"
    // instead of signing in (issue #365). Mirrors the deliberate full
    // reload the invite-accept flow already uses in join/[token].
    const destination = postLoginPath(
      inviteToken,
      searchParams.get('next'),
      data.session?.mfaRequired
    );
    window.location.href = destination;
  };

  return (
    <>
      <header className="mb-7">
        {inviteToken && (
          <span className="bg-primary/10 mb-4 flex size-12 items-center justify-center rounded-xl">
            <UsersRound className="text-primary size-6" />
          </span>
        )}
        <h1 className="text-foreground text-[28px] leading-tight font-semibold tracking-tight">
          {inviteToken ? t('titleAccept') : t('titleWelcome')}
        </h1>
        <p className="text-muted-foreground mt-1.5 text-[15px]">
          {inviteToken ? t('descAccept') : t('descWelcome')}
        </p>
        {linkSlug && (
          <p
            className="text-muted-foreground mt-1.5 text-sm break-words"
            data-testid="workspace-link-hint"
          >
            {t.rich('continueTo', {
              slug: linkSlug,
              b: (chunks) => (
                <strong className="text-foreground">{chunks}</strong>
              ),
            })}
          </p>
        )}
      </header>
      <GoogleSignIn />
      <form onSubmit={handleLogin} className="flex flex-col gap-4">
        {backToApp && !error && (
          <p role="status" className="bg-primary/10 rounded-lg px-4 py-3 text-sm">
            {t('backToApp')}
          </p>
        )}
        {linkErrorMessage && !error && (
          <div
            role="alert"
            className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200"
          >
            {linkErrorMessage}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="text-destructive rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm"
          >
            {error}
          </div>
        )}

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

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">{t('passwordLabel')}</Label>
            <Link
              href="/forgot-password"
              className="text-primary text-sm hover:underline"
            >
              {t('forgotPassword')}
            </Link>
          </div>
          <PasswordInput
            id="password"
            autoComplete="current-password"
            placeholder={t('passwordPlaceholder')}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            className="h-11 px-3.5"
          />
        </div>

        {needsMfa && (
          <div className="flex flex-col gap-2">
            <Label htmlFor="mfaCode">{bySms ? tSms('codeOrRecovery') : t('mfaCodeLabel')}</Label>
            <Input
              id="mfaCode"
              autoFocus
              autoComplete="one-time-code"
              value={mfaCode}
              onChange={(e) => setMfaCode(e.target.value)}
              required
              className="h-11 px-3.5"
            />
            {codeNote && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p role="status" className="text-muted-foreground text-sm">
                  {t(codeNote)}
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={loading}
                  onClick={() => {
                    // The password alone asks for a new code.
                    setMfaCode('');
                    void signIn('');
                  }}
                >
                  {t('sendNewCode')}
                </Button>
              </div>
            )}
          </div>
        )}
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
          {loading ? t('signingIn') : t('signIn')}
        </Button>
      </form>

      {unverified && (
        <Button
          variant="outline"
          className="mt-4 h-11 w-full"
          disabled={loading}
          onClick={async () => {
            setLoading(true);
            const result = await db.auth.resendVerification(email);
            setError(
              result.error?.message ??
                'If your email needs verification, a new link has been sent.'
            );
            setLoading(false);
          }}
        >
          Resend verification email
        </Button>
      )}

      <p className="text-muted-foreground mt-8 text-center text-sm lg:absolute lg:top-9 lg:end-10 lg:mt-0">
        {t('noAccount')}{' '}
        <Link
          href={
            inviteToken
              ? `/signup?invite=${encodeURIComponent(inviteToken)}`
              : '/signup'
          }
          className="text-primary font-medium hover:underline"
        >
          {t('createAccount')}
        </Link>
      </p>
    </>
  );
}
