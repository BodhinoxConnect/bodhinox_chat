'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { codeNoteKey } from '@/lib/auth/code-note';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const ERRORS = [
  'google_unavailable',
  'google_cancelled',
  'google_failed',
  'google_link_required',
  'google_no_workspace',
  'google_invite_unavailable',
  'google_rate_limited',
  'google_terms_required',
] as const;

/** Google's own "G", in its brand colours. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" className="size-[18px]" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

/**
 * "Continue with Google" for the login page, plus the second step for accounts with two-step
 * verification (the callback sends them back here with ?google=mfa). Hidden when the server has
 * no Google client configured.
 */
export function GoogleSignIn({ terms }: {
  /** The sign-up page while TERMS_VERSION is set: Google stays disabled until the terms are accepted. */
  terms?: { version: string; accepted: boolean };
} = {}) {
  const t = useTranslations('LoginPage.google');
  const tLogin = useTranslations('LoginPage');
  const tSms = useTranslations('MfaPage.sms');
  const searchParams = useSearchParams();
  const pendingMfa = searchParams.get('google') === 'mfa';
  // v1.4-q, v1.4-r, v2.3-c: the second step is a code by email, on WhatsApp or by SMS, which the callback sent (&sent=0: it could not, &limited=1: for a send limit).
  const method = searchParams.get('method');
  const sentCode = pendingMfa && (method === 'email' || method === 'whatsapp' || method === 'sms');
  const [codeSent, setCodeSent] = useState(searchParams.get('sent') !== '0');
  const [limited, setLimited] = useState(searchParams.get('limited') === '1');
  const errorCode = searchParams.get('error');
  const [configured, setConfigured] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/auth/google', { credentials: 'same-origin', cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((result) => active && setConfigured(result?.configured === true))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  async function resend() {
    setBusy(true);
    setMessage(null);
    try {
      const response = await authFetch('/api/auth/google/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resend: true }),
      });
      const result = await response.json();
      if (response.ok) { setCodeSent(result.sent === true); setLimited(result.limited === true); }
      else setMessage(result.error?.code === 'google_expired' ? t('mfaExpired') : (result.error?.message ?? t('failed')));
    } catch {
      setMessage(t('failed'));
    } finally {
      setBusy(false);
    }
  }

  const knownError = ERRORS.find((value) => value === errorCode);

  if (pendingMfa)
    return (
      <form
        className="mb-4 flex flex-col gap-3 rounded-lg border p-4"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setMessage(null);
          try {
            const response = await authFetch('/api/auth/google/callback', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ mfaCode: code }),
            });
            const result = await response.json();
            if (!response.ok) {
              setMessage(
                result.error?.code === 'google_expired'
                  ? t('mfaExpired')
                  : result.error?.code === 'device_approval_required'
                    ? tLogin('deviceApprovalRequired')
                    : result.error?.code === 'ip_not_allowed'
                    ? tLogin('ipNotAllowed')
                    : (result.error?.message ?? t('failed'))
              );
              return;
            }
            window.location.href = typeof result.redirect === 'string' && result.redirect.startsWith('/') ? result.redirect : '/dashboard';
          } catch {
            setMessage(t('failed'));
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="text-sm">{sentCode ? tLogin(codeNoteKey(method, codeSent, limited)) : t('mfaPrompt')}</p>
        <Label htmlFor="google-mfa-code">{pendingMfa && method === 'sms' ? tSms('codeOrRecovery') : t('mfaLabel')}</Label>
        <Input
          id="google-mfa-code"
          autoComplete="one-time-code"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          className="h-11 px-3.5"
          required
        />
        {message && (
          <p role="alert" className="text-destructive text-sm">
            {message}
          </p>
        )}
        <Button type="submit" disabled={busy || !code} className="h-11">
          {busy ? t('verifying') : t('mfaSubmit')}
        </Button>
        {sentCode && (
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void resend()}>
            {tLogin('sendNewCode')}
          </Button>
        )}
      </form>
    );

  if (!configured) return null;
  const start = new URLSearchParams();
  const next = searchParams.get('next');
  const invite = searchParams.get('invite');
  if (next) start.set('next', next);
  if (invite) start.set('invite', invite);
  if (terms) start.set('terms', terms.version);
  const query = start.toString();
  return (
    <div className="mb-5 flex flex-col gap-5">
      {knownError && (
        <div role="alert" className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">
          {t(`errors.${knownError}`)}
        </div>
      )}
      {terms && !terms.accepted ? (
        <Button type="button" variant="outline" className="h-11 w-full" disabled>
          <GoogleMark />
          {t('continue')}
        </Button>
      ) : (
        /* A full navigation, not a fetch: the start route redirects to Google. */
        <a
          href={`/api/auth/google/start${query ? `?${query}` : ''}`}
          className={cn(buttonVariants({ variant: 'outline' }), 'h-11 w-full')}
        >
          <GoogleMark />
          {t('continue')}
        </a>
      )}
      <div className="text-muted-foreground flex items-center gap-3 text-xs">
        <span className="bg-border h-px flex-1" />
        {t('or')}
        <span className="bg-border h-px flex-1" />
      </div>
    </div>
  );
}
