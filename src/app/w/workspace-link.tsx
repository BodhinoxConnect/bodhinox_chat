'use client';

// /w/<slug>, signed in: the link is resolved by the server among the user's own memberships only
// (GET /api/account/workspaces?slug=). Already in that workspace -> the dashboard. A member in
// another workspace confirms, and the existing switch mutation (POST, CSRF) moves the session;
// nothing switches on a GET. Otherwise one neutral card, the same for a link name that does not
// exist and a workspace the user is not a member of.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Building2, Loader2, MailX } from 'lucide-react';

import { AuthChecking, AuthHeader } from '@/components/auth/auth-shell';
import { Button, buttonVariants } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { toastSwitchFailure } from '@/components/workspaces/workspaces';
import { createClient } from '@/lib/data/client';
import { cn } from '@/lib/utils';

type Target = { accountId: string; name: string };

export function NoWorkspaceAccess() {
  const t = useTranslations('WorkspaceLink');
  return (
    <div data-testid="workspace-link-none">
      <AuthHeader icon={MailX} title={t('noAccessTitle')}>
        {t('noAccessBody')}
      </AuthHeader>
      <div>
        <Link
          href="/dashboard"
          className={cn(buttonVariants(), 'h-11 w-full text-[15px]')}
        >
          {t('toDashboard')}
        </Link>
      </div>
    </div>
  );
}

export function WorkspaceLink({ slug }: { slug: string | null }) {
  const t = useTranslations('WorkspaceLink');
  const tWorkspaces = useTranslations('Workspaces');
  const [target, setTarget] = useState<Target | null | undefined>(slug ? undefined : null);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (!slug) return;
    let live = true;
    (async () => {
      try {
        const res = await authFetch(
          `/api/account/workspaces?slug=${encodeURIComponent(slug)}`,
          { cache: 'no-store' }
        );
        if (res.status === 401) {
          window.location.replace(
            `/login?next=${encodeURIComponent(`/w/${slug}`)}`
          );
          return;
        }
        const body = (res.ok ? await res.json() : null) as {
          workspace?: (Target & { current: boolean }) | null;
        } | null;
        const workspace = body?.workspace ?? null;
        if (workspace?.current) {
          window.location.replace('/dashboard');
          return;
        }
        if (live)
          setTarget(
            workspace
              ? { accountId: workspace.accountId, name: workspace.name }
              : null
          );
      } catch {
        if (live) setTarget(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [slug]);

  const open = async () => {
    if (!target) return;
    setSwitching(true);
    const switched = await createClient().auth.switchAccount(target.accountId);
    if (switched.error) {
      toastSwitchFailure(tWorkspaces, switched.error.code, t('switchFailed'));
      setSwitching(false);
      return;
    }
    // A full load (not a client navigation), so every provider starts in the workspace the session now holds.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate reload after the tenant switch
    window.location.assign('/dashboard');
  };

  if (target === undefined)
    return <AuthChecking icon={Loader2}>{t('checking')}</AuthChecking>;
  if (!target) return <NoWorkspaceAccess />;
  return (
    <div data-testid="workspace-link-open">
      <AuthHeader
        icon={Building2}
        title={t('openTitle', { name: target.name })}
      >
        {t('openBody', { name: target.name })}
      </AuthHeader>
      <div>
        <Button
          className="h-11 w-full text-[15px]"
          onClick={open}
          disabled={switching}
        >
          {switching ? <Loader2 className="size-4 animate-spin" /> : null}
          {switching ? t('opening') : t('open')}
        </Button>
      </div>
    </div>
  );
}
