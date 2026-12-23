'use client';

// /workspaces: every workspace the signed-in user is a member of (GET /api/account/workspaces, their
// own memberships only), with its role and connected channels. "Open" switches the session through
// the existing switch mutation and loads the app's home; the current one links to its settings.

import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, Plus } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { CreateWorkspaceDialog } from '@/components/workspaces/create-workspace';
import { RoleChip } from '@/components/workspaces/role-chip';
import { WorkspaceInitial } from '@/components/workspaces/workspace-switcher';
import { channelNames, useWorkspaces, useWorkspaceSwitch, type WorkspaceItem } from '@/components/workspaces/workspaces';
import { cn } from '@/lib/utils';

/** Settings -> Workspace (settings-sections.ts). */
const WORKSPACE_SETTINGS_PATH = '/settings?tab=workspace';

export default function WorkspacesPage() {
  const t = useTranslations('Workspaces');
  const { workspaces, error, load } = useWorkspaces();
  const switcher = useWorkspaceSwitch();
  const [creating, setCreating] = useState(false);

  if (error && workspaces === null) return <InlineError message={t('loadFailed')} onRetry={() => void load()} />;
  if (workspaces === null)
    return (
      <div className="mx-auto w-full max-w-5xl">
        <PageLoading rows={6} />
      </div>
    );

  return (
    <div className="mx-auto w-full max-w-5xl" data-support-area="workspaces.page">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        primaryAction={
          <Button className="min-h-11 sm:min-h-8" onClick={() => setCreating(true)} disabled={!!switcher.switching}>
            <Plus className="size-4" />
            {t('create')}
          </Button>
        }
      />
      <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3" data-testid="workspaces-grid" data-support-area="workspaces.list">
        {workspaces.map((w) => (
          <li key={w.accountId}>
            <WorkspaceCard workspace={w} switching={switcher.switching} onOpen={() => void switcher.open(w.accountId)} />
          </li>
        ))}
      </ul>
      <CreateWorkspaceDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

function WorkspaceCard({ workspace: w, switching, onOpen }: { workspace: WorkspaceItem; switching: string | null; onOpen: () => void }) {
  const t = useTranslations('Workspaces');
  const lines = [
    { key: 'whatsapp', label: t('whatsapp'), text: channelLine(w.channels.whatsapp, w.whatsappNumbers, (count) => t('whatsappCount', { count })) },
    { key: 'instagram', label: t('instagram'), text: channelLine(w.channels.instagram, w.instagramAccounts, (count) => t('instagramCount', { count })) },
  ].filter((line) => line.text);
  const more = (count: number) => t('more', { count });

  function channelLine(names: string[], total: number, count: (n: number) => string): string | null {
    if (!total) return null;
    const shown = channelNames(names, total);
    return shown.names.length ? [...shown.names, ...(shown.extra ? [more(shown.extra)] : [])].join(' · ') : count(total);
  }

  return (
    <Card className="h-full" data-testid="workspace-card" data-workspace-id={w.accountId} data-current={w.current || undefined}>
      <CardHeader>
        <div className="flex min-w-0 items-center gap-3">
          <WorkspaceInitial name={w.name} />
          <CardTitle className="min-w-0 flex-1 truncate" title={w.name}>{w.name}</CardTitle>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <RoleChip role={w.role} />
          {w.current ? <Badge variant="secondary">{t('current')}</Badge> : null}
          {w.isDemo ? <Badge variant="outline" className="text-muted-foreground">{t('demo')}</Badge> : null}
        </div>
      </CardHeader>
      <CardContent className="flex-1 space-y-1 text-sm">
        {lines.length ? (
          lines.map((line) => (
            <p key={line.key} className="min-w-0 truncate">
              <span className="text-muted-foreground">{line.label}</span> {line.text}
            </p>
          ))
        ) : (
          <p className="text-muted-foreground">{t('noChannels')}</p>
        )}
      </CardContent>
      <CardFooter>
        {w.current ? (
          <Link href={WORKSPACE_SETTINGS_PATH} className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 w-full sm:min-h-8')}>
            {t('settings')}
          </Link>
        ) : (
          <Button className="min-h-11 w-full sm:min-h-8" onClick={onOpen} disabled={!!switching} aria-label={t('openNamed', { name: w.name })}>
            {switching === w.accountId ? <Loader2 className="size-4 animate-spin" /> : null}
            {switching === w.accountId ? t('opening') : t('open')}
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}
