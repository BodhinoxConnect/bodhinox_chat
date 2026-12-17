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
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { cn } from '@/lib/utils';

type Target = { accountId: string; name: string };

export function NoWorkspaceAccess() {
  const t = useTranslations('WorkspaceLink');
  return (
    <Card className="border-border bg-card w-full max-w-md" data-testid="workspace-link-none">
      <CardHeader className="items-center text-center">
        <div className="bg-muted mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
          <MailX className="text-muted-foreground h-6 w-6" />
        </div>
        <CardTitle className="text-foreground text-xl">{t('noAccessTitle')}</CardTitle>
        <CardDescription className="text-muted-foreground">{t('noAccessBody')}</CardDescription>
      </CardHeader>
      <CardContent>
        <Link href="/dashboard" className={cn(buttonVariants(), 'w-full')}>{t('toDashboard')}</Link>
      </CardContent>
    </Card>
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
        const res = await authFetch(`/api/account/workspaces?slug=${encodeURIComponent(slug)}`, { cache: 'no-store' });
        if (res.status === 401) {
          window.location.replace(`/login?next=${encodeURIComponent(`/w/${slug}`)}`);
          return;
        }
        const body = (res.ok ? await res.json() : null) as { workspace?: (Target & { current: boolean }) | null } | null;
        const workspace = body?.workspace ?? null;
        if (workspace?.current) {
          window.location.replace('/dashboard');
          return;
        }
        if (live) setTarget(workspace ? { accountId: workspace.accountId, name: workspace.name } : null);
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
      toast.error(switched.error.code === 'device_approval_required' ? tWorkspaces('deviceApprovalRequired') : t('switchFailed'));
      setSwitching(false);
      return;
    }
    // A full load (not a client navigation), so every provider starts in the workspace the session now holds.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate reload after the tenant switch
    window.location.assign('/dashboard');
  };

  if (target === undefined)
    return (
      <Card className="border-border bg-card w-full max-w-md">
        <CardContent className="flex flex-col items-center gap-3 py-12">
          <Loader2 className="text-primary size-6 animate-spin" />
          <p className="text-muted-foreground text-sm">{t('checking')}</p>
        </CardContent>
      </Card>
    );
  if (!target) return <NoWorkspaceAccess />;
  return (
    <Card className="border-border bg-card w-full max-w-md" data-testid="workspace-link-open">
      <CardHeader className="items-center text-center">
        <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
          <Building2 className="text-primary h-6 w-6" />
        </div>
        <CardTitle className="text-foreground text-xl">{t('openTitle', { name: target.name })}</CardTitle>
        <CardDescription className="text-muted-foreground">{t('openBody', { name: target.name })}</CardDescription>
      </CardHeader>
      <CardContent>
        <Button className="w-full" onClick={open} disabled={switching}>
          {switching ? <Loader2 className="size-4 animate-spin" /> : null}
          {switching ? t('opening') : t('open')}
        </Button>
      </CardContent>
    </Card>
  );
}
