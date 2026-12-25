'use client';
import { authFetch } from '@/lib/auth/client';

// ============================================================
// /join/[token] — invitation redemption landing page.
//
// Four UI states driven by:
//   - the peek result (server-validated invite payload), and
//   - whether the visitor is currently authenticated.
//
//   ┌──────────────────────┬───────────────┬─────────────────────────┐
//   │ peek                 │ auth          │ render                   │
//   ├──────────────────────┼───────────────┼─────────────────────────┤
//   │ loading              │ —             │ spinner                  │
//   │ ok:false (any reason)│ —             │ friendly error + signup  │
//   │ ok:true              │ signed out    │ "Sign up" + "Sign in"    │
//   │ ok:true              │ signed in     │ "Accept" button → redeem │
//   └──────────────────────┴───────────────┴─────────────────────────┘
//
// We deliberately do NOT redeem automatically on page load — the
// invitee should confirm what account/role they're accepting.
// Auto-redeem would also race with the signup flow returning to
// this page after email verification.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import {
  AlertTriangle,
  CheckCircle,
  Loader2,
  MailX,
  ShieldCheck,
  UsersRound,
} from 'lucide-react';

import { AuthChecking, AuthHeader } from '@/components/auth/auth-shell';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toastSwitchFailure } from '@/components/workspaces/workspaces';
import { createClient } from '@/lib/data/client';
import { forgetPlaces } from '@/components/inbox/saved-places';

interface PeekOk {
  ok: true;
  account_name: string;
  role: 'admin' | 'agent' | 'viewer';
  expires_at: string;
}
interface PeekFail {
  ok: false;
  reason: 'not_found' | 'used' | 'expired' | 'server_error';
}
type PeekResult = PeekOk | PeekFail;

// Message keys per peek failure reason — resolved through `t` inside
// the component (hooks can't run at module level). Snake_case reasons
// come from the API; the catalogue uses camelCase leaves.
const FAIL_KEY: Record<
  PeekFail['reason'],
  'notFound' | 'used' | 'expired' | 'serverError'
> = {
  not_found: 'notFound',
  used: 'used',
  expired: 'expired',
  server_error: 'serverError',
};

export default function JoinPage() {
  const params = useParams<{ token: string }>();
  const token = params?.token;
  const t = useTranslations('JoinPage');
  const tWorkspaces = useTranslations('Workspaces');
  // Role labels are shared with Settings → Members so the invite page
  // and the member list always agree on what a role is called.
  const tRoles = useTranslations('Settings.roles');

  const [peek, setPeek] = useState<PeekResult | null>(null);
  // Local auth probe — the AuthProvider lives inside the (dashboard)
  // route group, so it doesn't reach this page. We ask the auth client
  // directly the same way `/login` and `/signup` do.
  const [authedUserId, setAuthedUserId] = useState<string | null | undefined>(
    undefined // undefined = unknown / still loading; null = signed out
  );
  const [accepting, setAccepting] = useState(false);
  // `redeem_invitation` returns 409 when the caller is already a member
  // of the inviting workspace. A transient toast wasn't enough — surface
  // a blocking modal with a clear next step (sign out, use another email).
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  // Extracted so the "Try again" button on the server_error card
  // can re-run the same logic without remounting the component.
  const loadPeekAndAuth = useCallback(async () => {
    if (!token) return;
    setPeek(null);
    setAuthedUserId(undefined);
    try {
      const [peekRes, authRes] = await Promise.all([
        authFetch(`/api/invitations/${encodeURIComponent(token)}/peek`, {
          cache: 'no-store',
        }),
        createClient().auth.getUser(),
      ]);
      const peekBody = (await peekRes.json()) as PeekResult;
      setPeek(peekBody);
      setAuthedUserId(authRes.data.user?.id ?? null);
    } catch (err) {
      console.error('[join] peek error:', err);
      setPeek({ ok: false, reason: 'server_error' });
      setAuthedUserId(null);
    }
  }, [token]);

  // Fetch peek + auth state on mount. The peek endpoint is
  // rate-limited per-IP (30/min) so double-mounting in React 19
  // strict mode dev is harmless. We also use the `cancelled` flag
  // to drop setState calls if the component unmounts mid-fetch.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    (async () => {
      try {
        const [peekRes, authRes] = await Promise.all([
          authFetch(`/api/invitations/${encodeURIComponent(token)}/peek`, {
            cache: 'no-store',
          }),
          createClient().auth.getUser(),
        ]);
        const peekBody = (await peekRes.json()) as PeekResult;
        if (cancelled) return;
        setPeek(peekBody);
        setAuthedUserId(authRes.data.user?.id ?? null);
      } catch (err) {
        console.error('[join] peek error:', err);
        if (cancelled) return;
        setPeek({ ok: false, reason: 'server_error' });
        setAuthedUserId(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleAccept = useCallback(async () => {
    if (!token) return;
    setAccepting(true);
    try {
      const res = await authFetch(
        `/api/invitations/${encodeURIComponent(token)}/redeem`,
        { method: 'POST' }
      );
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        // 409 = caller is already a member of this workspace. We open
        // a modal so the user has a clear next-action (sign out → use a
        // different email) rather than a 3-second toast.
        if (res.status === 409) {
          setConflictMessage(payload.error || t('conflictDefault'));
        } else {
          toast.error(payload.error || t('acceptFailed'));
        }
        setAccepting(false);
        return;
      }
      const joined = (await res.json()) as { accountId?: string };
      if (!joined.accountId)
        throw new Error('Invitation response missing organization');
      const switched = await createClient().auth.switchAccount(
        joined.accountId
      );
      if (switched.error) {
        toastSwitchFailure(tWorkspaces, switched.error.code, switched.error.message);
        setAccepting(false);
        return;
      }
      toast.success(t('welcome'));
      // Reload after the authorized organization switch issues a tenant-bound JWT.
      window.location.href = '/dashboard';
    } catch (err) {
      console.error('[join] redeem error:', err);
      toast.error(t('serverUnreachable'));
      setAccepting(false);
    }
  }, [token, t, tWorkspaces]);

  const handleSignOutAndRetry = useCallback(async () => {
    setSigningOut(true);
    try {
      await createClient().auth.signOut();
      forgetPlaces();
      // Hard reload so the new auth state propagates everywhere
      // (middleware, AuthProvider). Preserves the invite token in
      // the URL so the rebuilt page renders the signed-out CTA path.
      window.location.reload();
    } catch (err) {
      console.error('[join] sign-out error:', err);
      toast.error(t('signOutFailed'));
      setSigningOut(false);
    }
  }, [t]);

  // ----- Loading state (peek pending OR auth not yet resolved) -----
  if (peek === null || authedUserId === undefined) {
    return <AuthChecking icon={Loader2}>{t('verifying')}</AuthChecking>;
  }

  // ----- Peek failed -----
  if (!peek.ok) {
    const failKey = FAIL_KEY[peek.reason];
    return (
      <>
        <AuthHeader icon={MailX} title={t(`fail.${failKey}Title`)}>
          {t(`fail.${failKey}Body`)}
        </AuthHeader>
        <div className="flex flex-col gap-3">
          {/* For server_error the failure is transient — the network
              flapped or the peek endpoint hiccupped. Try-again is
              the right primary action; the "create account" /
              "sign in" links stay as secondary options. Other
              failure reasons (not_found / used / expired) are
              terminal for this token, so no retry — just the
              signup/sign-in escape hatches. */}
          {peek.reason === 'server_error' ? (
            <>
              <Button
                onClick={loadPeekAndAuth}
                className="h-11 w-full text-[15px]"
              >
                {t('tryAgain')}
              </Button>
              <Link
                href="/signup"
                className={cn(
                  buttonVariants({ variant: 'outline' }),
                  'h-11 w-full text-[15px]'
                )}
              >
                {t('createNewAccount')}
              </Link>
            </>
          ) : (
            <>
              <Link
                href="/signup"
                className={cn(buttonVariants(), 'h-11 w-full text-[15px]')}
              >
                {t('createNewAccount')}
              </Link>
              <Link
                href="/login"
                className={cn(
                  buttonVariants({ variant: 'outline' }),
                  'h-11 w-full text-[15px]'
                )}
              >
                {t('signIn')}
              </Link>
            </>
          )}
        </div>
      </>
    );
  }

  // ----- Peek OK -----
  const inviteHeader = (
    <AuthHeader
      icon={UsersRound}
      title={t.rich('invitedTo', {
        name: peek.account_name,
        account: (chunks) => <span className="text-primary">{chunks}</span>,
      })}
    >
      {t.rich('joinAs', {
        role: tRoles(peek.role),
        date: new Date(peek.expires_at).toLocaleDateString(undefined, {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        }),
        badge: (chunks) => (
          <span className="text-foreground inline-flex items-center gap-1">
            <ShieldCheck className="text-primary size-3.5" />
            {chunks}
          </span>
        ),
      })}
    </AuthHeader>
  );

  // ----- Authed: show Accept button -----
  if (authedUserId) {
    return (
      <>
        <>
          {inviteHeader}
          <div className="flex flex-col gap-3">
            <Button
              onClick={handleAccept}
              disabled={accepting}
              className="h-11 w-full text-[15px]"
            >
              {accepting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('accepting')}
                </>
              ) : (
                <>
                  <CheckCircle className="size-4" />
                  {t('acceptInvitation')}
                </>
              )}
            </Button>
            <p className="text-muted-foreground text-center text-xs">
              {t('acceptNote', { name: peek.account_name })}
            </p>
          </div>
        </>

        {/* Conflict modal — opens when the redeem endpoint returns 409
            (caller is already a member of this workspace).
            Blocks the flow until the user picks a recovery action so
            they aren't stuck retrying an inevitable failure. */}
        <Dialog
          open={conflictMessage !== null}
          onOpenChange={(open) => {
            if (!open) setConflictMessage(null);
          }}
        >
          <DialogContent className="bg-popover border-border sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-popover-foreground flex items-center gap-2">
                <AlertTriangle className="size-4 text-amber-400" />
                {t('conflictTitle', { name: peek.account_name })}
              </DialogTitle>
              <DialogDescription className="text-muted-foreground">
                {conflictMessage}
              </DialogDescription>
            </DialogHeader>
            <div className="text-muted-foreground space-y-2 py-2 text-xs">
              <p>
                {t.rich('conflictBody', {
                  name: peek.account_name,
                  account: (chunks) => (
                    <span className="text-popover-foreground">{chunks}</span>
                  ),
                })}
              </p>
            </div>
            <DialogFooter className="bg-popover border-border">
              <Button
                variant="outline"
                onClick={() => setConflictMessage(null)}
                className="border-border text-popover-foreground hover:bg-muted"
              >
                {t('staySignedIn')}
              </Button>
              <Button
                onClick={handleSignOutAndRetry}
                disabled={signingOut}
                className="bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {signingOut ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t('signingOut')}
                  </>
                ) : (
                  t('signOutSwitch')
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  // ----- Not authed: prompt to sign up or sign in -----
  // Signing up from here joins this workspace directly with the invited
  // role (no personal workspace); signing in returns here to accept.
  return (
    <>
      {inviteHeader}
      <div className="flex flex-col gap-3">
        <Link
          href={`/signup?invite=${encodeURIComponent(token!)}`}
          className={cn(buttonVariants(), 'h-11 w-full text-[15px]')}
        >
          {t('createAndJoin')}
        </Link>
        <Link
          href={`/login?invite=${encodeURIComponent(token!)}`}
          className={cn(
            buttonVariants({ variant: 'outline' }),
            'h-11 w-full text-[15px]'
          )}
        >
          {t('haveAccount')}
        </Link>
      </div>
    </>
  );
}
